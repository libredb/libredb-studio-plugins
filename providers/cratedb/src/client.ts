/**
 * The only module that sends a request, over the SDK's text transport: never a redirect followed, never the same
 * request twice. There is one address, and the statement is in the body.
 *
 * There are two transports. One sends everything but what ends a statement: that has sockets of its own, so a cancel
 * never waits behind the statements it is for.
 *
 * An answer is read whole, bounded in bytes and parts before it is parsed, or in parts for the editor's rows. The
 * password ends here: no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextAnswerInParts } from "@libredb/provider-sdk/net";
import { jsonOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, brokeOff, configError, CratedbError, seconds } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
/** Those that end a statement, beside the others. */
const MAX_STOPS_IN_FLIGHT = 2;
const MAX_ANSWER_MIB = 16;

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set<string | undefined>(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export interface CratedbRequest {
  readonly sql: string;
  /** What stands for each `?` of the statement. */
  readonly args?: readonly unknown[];
  /** Whether the connection is given up behind the statement, which may have changed its settings. */
  readonly changesSession?: boolean;
}

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** What ends a statement of the editor, which has no time of its own: its run ends it (stop.ts). */
export interface StatementBounds {
  readonly signal: AbortSignal;
  /** Ends the request only until it can be written to a connection. */
  readonly signalUntilSent: AbortSignal;
}

export interface Answer {
  readonly body: unknown;
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: CratedbRequest) => Promise<Answer>;

export interface Client {
  send(request: CratedbRequest, bounds: RequestBounds): Promise<Answer>;
  /** `send` over the sockets kept for what ends a statement. */
  sendStop(request: CratedbRequest, bounds: RequestBounds): Promise<Answer>;
  /** Sends one request and answers once the head of its answer came, for a status that is a success. */
  sendForParts(request: CratedbRequest, bounds: StatementBounds): Promise<TextAnswerInParts>;
  /** A failure of the transport while an answer is read in parts, as the package words it; any other as it is. */
  worded(error: unknown): unknown;
  /** `text` of an answer as it may be shown: withheld where it holds the password. */
  filtered(text: string): string;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const CLOSED = "The connection was closed while the request was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const NOT_HTTP =
  "The answer is not one of HTTP. Port takes CrateDB's HTTP port, 4200 unless configured otherwise, and neither the PostgreSQL port 5432 nor 4300, the one between nodes.";
const NO_ANSWER = "Check Host, Port and the network path.";
/** The SDK's words for an answer whose end never came. */
const TRUNCATED = "The server ended the response before it was complete";

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authority, schema, authorization, secretForms } = options;
  const url = endpointUrl(origin, "/_sql", configError, new URLSearchParams({ types: "" }));
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      authority,
      maxSockets,
      headers: {
        "user-agent": "LibreDB-Studio",
        accept: "application/json",
        ...(authorization === undefined ? {} : { authorization }),
        ...(schema === undefined ? {} : { "default-schema": schema }),
      },
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [work, stops] = [transportOf(MAX_IN_FLIGHT), transportOf(MAX_STOPS_IN_FLIGHT)];
  let closed = false;

  const worded = (error: unknown, timeoutMs = 0): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: CratedbError["kind"], sentence: string) =>
      new CratedbError(kind, sentence, { unsettled: true });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${seconds(timeoutMs)}. ${NO_ANSWER}`);
      case "aborted":
        if (closed) return lost("connection", CLOSED);
        return new CratedbError("cancelled", "The request was cancelled.", {
          unsettled: true,
          neverSent: neverSent(error),
        });
      case "too-large":
        return new CratedbError("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new CratedbError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      case "unreachable":
        return new CratedbError("connection", `${reason} ${NO_ANSWER}`);
      default:
        if (error.message.startsWith(TRUNCATED)) return brokeOff();
        // The code of the parser that reads an answer's head.
        if (error.code?.startsWith("HPE_") === true) return lost("connection", NOT_HTTP);
        return new CratedbError("connection", `${reason} Check Host, Port, SSL / TLS and the network path.`, {
          unsettled: !NO_CONNECTION.has(error.code),
        });
    }
  };

  const prepared = ({ sql, args, changesSession }: CratedbRequest) => ({
    method: "POST" as const,
    url,
    body: JSON.stringify({ stmt: sql, args }),
    ...(changesSession === true ? { closesConnection: true } : {}),
  });

  const sendOver =
    (transport: typeof work): Client["send"] =>
    async (request, { signal, timeoutMs }) => {
      if (timeoutMs <= 0) throw new CratedbError("timeout", "No time was left to send the request.");
      try {
        const { status, text } = await transport.request({
          ...prepared(request),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const body = jsonOf(text);
        if (status !== 200) throw refusalOf({ status, text, body }, secretForms);
        return { body, bytes: Buffer.byteLength(text, "utf8") };
      } catch (error) {
        throw worded(error, timeoutMs);
      }
    };

  return {
    send: sendOver(work),
    sendStop: sendOver(stops),
    async sendForParts(request, signals) {
      try {
        const answer = await work.requestInParts({ ...prepared(request), ...signals });
        if (answer.status === 200) return answer;
        const text = await answer.rest(MAX_ANSWER_MIB * 1_048_576);
        throw refusalOf({ status: answer.status, text, body: jsonOf(text) }, secretForms);
      } catch (error) {
        throw worded(error);
      }
    },
    worded,
    filtered: (text) => serverText(text, secretForms),
    close() {
      closed = true;
      work.close();
      stops.close();
    },
  };
}
