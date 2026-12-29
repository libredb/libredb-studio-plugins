/**
 * The only module that sends a request, over the SDK's text transport: never a redirect followed, never the same
 * request twice. Every request is a GET, and a statement stands in its address.
 *
 * There are two transports. One sends everything but what ends a statement: that has sockets of its own, so a cancel
 * never waits behind the statements it is for.
 *
 * An answer is read whole, bounded in bytes and parts before it is parsed, or in parts for the editor's rows. The
 * password ends here: no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextAnswerInParts } from "@libredb/provider-sdk/net";
import { errorOf, isObject, jsonOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, notQuestdb, QuestdbError } from "./errors";
import { failureOf, quotedText, refusalOf } from "./refusals";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

const PATHS = Object.freeze({ settings: "/settings", exec: "/exec", validate: "/api/v1/sql/validate" });

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
/** Those of them that end a statement, beside the others. */
const MAX_STOPS_IN_FLIGHT = 2;
const MAX_ANSWER_MIB = 16;
/** The encoded length from which a server's default request buffer may be too small for a statement. */
const LONG_STATEMENT = 30_000;

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export interface QuestdbRequest {
  readonly route: keyof typeof PATHS;
  readonly sql?: string;
  /** The first and the last row asked for, counted from 1. */
  readonly limit?: string;
}

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** What ends a statement of the editor: its time is only told to the server, and its run ends it (stop.ts). */
export interface StatementBounds extends RequestBounds {
  /** Ends the request only until it can be written to a connection. */
  readonly signalUntilSent: AbortSignal;
}

export interface Answer {
  /** The answer's JSON, an object. */
  readonly body: unknown;
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: QuestdbRequest) => Promise<Answer>;

export interface Client {
  send(request: QuestdbRequest, bounds: RequestBounds): Promise<Answer>;
  /** `send` over the sockets kept for what ends a statement. */
  sendStop(request: QuestdbRequest, bounds: RequestBounds): Promise<Answer>;
  /** Sends one request and answers once the head of its answer came, for a status that is a success. */
  sendForParts(request: QuestdbRequest, bounds: StatementBounds): Promise<TextAnswerInParts>;
  /** A failure of the transport while an answer is read in parts, as the package words it; any other as it is. */
  worded(error: unknown, request: QuestdbRequest, timeoutMs: number): unknown;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const CLOSED = "The connection was closed while the request was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const BROKEN_ANSWER =
  "The server's answer could not be read. Look at the casts and the functions of the statement: a value of its rows may not fit its type.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authorization, secretForms } = options;
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: {
        "user-agent": "LibreDB-Studio",
        accept: "application/json",
        ...(authorization === undefined ? {} : { authorization }),
      },
      requestHeaderNames: ["statement-timeout"],
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [work, stops] = [transportOf(MAX_IN_FLIGHT), transportOf(MAX_STOPS_IN_FLIGHT)];
  let closed = false;
  const credential = authorization?.slice("Basic ".length);

  /** The address of a request, a space in it written as one: a literal plus sign is escaped already. */
  const urlOf = ({ route, sql, limit }: QuestdbRequest): string => {
    const params = new URLSearchParams({
      ...(sql === undefined ? {} : { query: sql }),
      ...(limit === undefined ? {} : { limit }),
      ...(route === "exec" ? { quoteLargeNum: "true" } : {}),
    });
    return endpointUrl(origin, PATHS[route], configError, params).replaceAll("+", "%20");
  };

  const worded = (error: unknown, request: QuestdbRequest, timeoutMs: number): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: QuestdbError["kind"], sentence: string) =>
      new QuestdbError(kind, sentence, { unsettled: true });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
      case "aborted":
        if (closed) return lost("connection", CLOSED);
        return new QuestdbError("cancelled", "The request was cancelled.", {
          unsettled: true,
          neverSent: neverSent(error),
        });
      case "too-large":
        return new QuestdbError("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new QuestdbError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      case "unreachable":
        return new QuestdbError("connection", `${reason} Check Host, Port and the network path.`);
      default: {
        const { length } = urlOf(request);
        if (length > LONG_STATEMENT && /^(?:ECONNRESET|EPIPE)$/.test(error.code ?? "")) {
          return lost(
            "query",
            `The server closed the connection without an answer. This statement takes ${length.toLocaleString("en-US")} bytes in the request, and QuestDB takes about 32,000 unless http.request.header.buffer.size is larger. It runs none that is too long.`,
          );
        }
        // The open reads an answer of another route first, so what is at the port is no other protocol.
        if (request.route === "exec" && error.code?.startsWith("HPE_") === true) return lost("query", BROKEN_ANSWER);
        return new QuestdbError("connection", `${reason} Check Host, Port and the network path.`, {
          unsettled: !NO_CONNECTION.has(error.code ?? ""),
        });
      }
    }
  };

  /** The request as the transport sends it, with the time the server gives a statement. */
  const prepared = (request: QuestdbRequest, timeoutMs: number) => {
    if (timeoutMs <= 0) throw new QuestdbError("timeout", "No time was left to send the request.");
    return {
      method: "GET" as const,
      url: urlOf(request),
      ...(request.route === "exec" ? { headers: { "statement-timeout": String(Math.ceil(timeoutMs)) } } : {}),
    };
  };

  const sendOver =
    (transport: typeof work): Client["send"] =>
    async (request, { signal, timeoutMs }) => {
      try {
        const { status, text } = await transport.request({
          ...prepared(request, timeoutMs),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const body = jsonOf(text);
        if (status !== 200) throw refusalOf({ status, text, body }, secretForms);
        if (!isObject(body)) throw notQuestdb();
        const error = errorOf(body);
        if (error !== undefined) throw failureOf(error, secretForms, { status });
        if (credential !== undefined && text.includes(credential)) {
          throw new QuestdbError("connection", HOLDS_CREDENTIAL);
        }
        return { body, bytes: Buffer.byteLength(text, "utf8") };
      } catch (error) {
        throw worded(error, request, timeoutMs);
      }
    };

  return {
    send: sendOver(work),
    sendStop: sendOver(stops),
    async sendForParts(request, { timeoutMs, ...signals }) {
      try {
        const answer = await work.requestInParts({ ...prepared(request, timeoutMs), ...signals });
        if (answer.status === 200) return answer;
        const text = await answer.rest(MAX_ANSWER_MIB * 1_048_576);
        throw refusalOf({ status: answer.status, text, body: jsonOf(text) }, secretForms);
      } catch (error) {
        throw worded(error, request, timeoutMs);
      }
    },
    worded,
    close() {
      closed = true;
      work.close();
      stops.close();
    },
  };
}
