/**
 * The only module that sends a request, over the SDK's text transport: never a redirect followed, never the same
 * request twice. Every request is one POST to the SQL route with the statement in its body, so no log of a proxy holds
 * it.
 *
 * An answer is read whole, bounded in bytes and values before it is parsed, or in parts for the editor's rows. The
 * password ends here: no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextAnswerInParts } from "@libredb/provider-sdk/net";
import { errorOf, jsonOf, outputOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, GreptimedbError, notGreptimedb } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
const MAX_ANSWER_MIB = 16;

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * Whether `code` says that this side refused the server's certificate, which ends the handshake before any request. A
 * record that cannot be read has the other codes, in a handshake and behind it.
 */
const refusesCertificate = (code = "ERR_"): boolean =>
  code === "ERR_TLS_CERT_ALTNAME_INVALID" || !(code.startsWith("ERR_") || code === "EPROTO");

/** What a runtime calls an answer whose headers are too long: the server repeats an error's words in one. */
const LONG_HEADERS = "HPE_HEADER_OVERFLOW";

export interface GreptimedbRequest {
  readonly sql: string;
  /** The most rows of the answer. */
  readonly limit?: number;
}

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface Answer {
  /** The answer's JSON, which holds the output of one statement. */
  readonly body: unknown;
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: GreptimedbRequest) => Promise<Answer>;

export interface Client {
  send(request: GreptimedbRequest, bounds: RequestBounds): Promise<Answer>;
  /**
   * Sends one request and answers once the head of its answer came, for a status that is a success. Its run ends it by
   * the signal, so it has no time of its own.
   */
  sendForParts(request: GreptimedbRequest, signal: AbortSignal): Promise<TextAnswerInParts>;
  /** A failure of the transport while an answer is read in parts, as the package words it; any other as it is. */
  worded(error: unknown): unknown;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const ERROR_TOO_LONG = "The server answered with an error that is too long to be read here. Shorten the statement.";
const CLOSED = "The connection was closed while the request was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, database, authorization, secretForms } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      ...(authorization === undefined ? {} : { authorization }),
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  let closed = false;
  const credential = authorization?.slice("Basic ".length);

  const requestOf = ({ sql, limit }: GreptimedbRequest) => {
    const params = new URLSearchParams({
      db: database,
      format: "greptimedb_v1",
      ...(limit === undefined ? {} : { limit: String(limit) }),
    });
    return { method: "POST" as const, url: endpointUrl(origin, "/v1/sql", configError, params), form: { sql } };
  };

  const worded = (error: unknown, timeoutMs = 0): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: GreptimedbError["kind"], sentence: string) =>
      new GreptimedbError(kind, sentence, { unsettled: true });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
      case "aborted":
        if (closed) return lost("connection", CLOSED);
        return new GreptimedbError("cancelled", "The request was cancelled.", {
          unsettled: true,
          neverSent: neverSent(error),
        });
      case "too-large":
        return lost("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new GreptimedbError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
          { unsettled: !refusesCertificate(error.code) },
        );
      case "unreachable":
        return new GreptimedbError("connection", `${reason} Check Host, Port and the network path.`);
      default:
        if (error.code === LONG_HEADERS) return lost("query", ERROR_TOO_LONG);
        return new GreptimedbError("connection", `${reason} Check Host, Port and the network path.`, {
          unsettled: !NO_CONNECTION.has(error.code ?? ""),
        });
    }
  };

  return {
    async send(request, { signal, timeoutMs }) {
      if (timeoutMs <= 0) throw new GreptimedbError("timeout", "No time was left to send the request.");
      try {
        const { status, text } = await transport.request({
          ...requestOf(request),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const body = jsonOf(text);
        if (status !== 200 || errorOf(body) !== undefined) throw refusalOf({ status, body }, secretForms);
        if (outputOf(body) === undefined) throw notGreptimedb();
        if (credential !== undefined && text.includes(credential)) {
          throw new GreptimedbError("connection", HOLDS_CREDENTIAL);
        }
        return { body, bytes: Buffer.byteLength(text, "utf8") };
      } catch (error) {
        throw worded(error, timeoutMs);
      }
    },
    async sendForParts(request, signal) {
      try {
        const answer = await transport.requestInParts({ ...requestOf(request), signal });
        if (answer.status === 200) return answer;
        const text = await answer.rest(MAX_ANSWER_MIB * 1_048_576);
        throw refusalOf({ status: answer.status, body: jsonOf(text) }, secretForms);
      } catch (error) {
        throw worded(error);
      }
    },
    worded: (error) => worded(error),
    close() {
      closed = true;
      transport.close();
    },
  };
}
