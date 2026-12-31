/**
 * The only module that sends a request, over the SDK's text transport: never a redirect followed, never the same
 * request twice, and only two routes of the API, its root and the one that runs a statement.
 *
 * There are two transports. One sends everything but what ends a statement: that has a socket of its own, so a stop
 * never waits behind the statements it is for. No cookie is kept, so each request signs in by itself.
 *
 * Every request for a statement states the most rows it wants, since the API answers all of them where it reads no
 * whole number of at least 1. The password ends here: no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextResponse } from "@libredb/provider-sdk/net";
import { errorsOf, isObject, jsonOf, readAnswer, type ResultSet } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, IrisError, notIris } from "./errors";
import { API_VERSION } from "./opening";
import { failureOf, quotedText, refusalOf } from "./refusals";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. The smallest licence has 8 for everybody. */
export const MAX_IN_FLIGHT = 2;
const MAX_STOPS_IN_FLIGHT = 1;
const MAX_ROOT_MIB = 1;

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * Whether `code` says that this side refused the server's certificate, which ends the handshake before any request. A
 * record that cannot be read has the other codes, in a handshake and behind it.
 */
const refusesCertificate = (code = "ERR_"): boolean =>
  code === "ERR_TLS_CERT_ALTNAME_INVALID" || !(code.startsWith("ERR_") || code === "EPROTO");

/** What ends a request, and the most it may take and answer. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** Ends the request only until it can be written to a connection. */
  readonly signalUntilSent?: AbortSignal;
  readonly timeoutMs: number;
  readonly maxMiB: number;
}

export interface StatementRequest {
  readonly sql: string;
  readonly parameters?: readonly string[];
  /** The most rows of each result set. */
  readonly max: number;
}

export interface Client {
  /** The text of the API's root. */
  root(bounds: Omit<RequestBounds, "maxMiB">): Promise<string>;
  /** Runs one statement and answers its result sets, none for a statement without one. */
  query(request: StatementRequest, bounds: RequestBounds): Promise<readonly ResultSet[]>;
  /** `query` over the socket kept for what ends a statement. */
  queryForStop(request: StatementRequest, bounds: RequestBounds): Promise<readonly ResultSet[]>;
  close(): void;
}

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

const isJson = (contentType: string | null): boolean => /^application\/json(?:$|[ ;])/i.test(contentType ?? "");

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, path, namespace, authorization, secretForms } = options;
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: { "user-agent": "LibreDB-Studio", accept: "application/json", authorization },
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [work, stops] = [transportOf(MAX_IN_FLIGHT), transportOf(MAX_STOPS_IN_FLIGHT)];
  const credential = authorization.slice("Basic ".length);
  let closed = false;

  const worded = (error: unknown, { timeoutMs, maxMiB }: Pick<RequestBounds, "timeoutMs" | "maxMiB">): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: IrisError["kind"], sentence: string) => new IrisError(kind, sentence, { unsettled: true });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
      case "aborted":
        if (closed) return lost("connection", CLOSED);
        return new IrisError("cancelled", "The request was cancelled.", {
          unsettled: true,
          neverSent: neverSent(error),
        });
      case "too-large":
        return lost(
          "byte-budget-refusal",
          `The answer is larger than ${maxMiB} MiB, the most this package reads at once. Choose fewer columns or rows.`,
        );
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new IrisError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
          { unsettled: !refusesCertificate(error.code) },
        );
      case "unreachable":
        return new IrisError("connection", `${reason} Check Host, Port and the network path.`);
      default:
        return new IrisError("connection", `${reason} Check Host, Port and the network path.`, {
          unsettled: !NO_CONNECTION.has(error.code ?? ""),
        });
    }
  };

  /** Sends one request and hands `read` its text, when the status and the content type are those of an answer. */
  const send = async <T>(
    transport: typeof work,
    request: { readonly method: "GET" | "POST"; readonly url: string; readonly body?: string },
    bounds: RequestBounds,
    read: (text: string) => T,
  ): Promise<T> => {
    const { signal, signalUntilSent, timeoutMs, maxMiB } = bounds;
    if (timeoutMs <= 0) {
      throw new IrisError("timeout", "No time was left to send the request.", { neverSent: true });
    }
    try {
      const { status, contentType, text }: TextResponse = await transport.request({
        ...request,
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
        ...(signalUntilSent === undefined ? {} : { signalUntilSent }),
        maxResponseBytes: maxMiB * 1_048_576,
      });
      if (status !== 200) {
        const body = isJson(contentType) ? jsonOf(text) : undefined;
        const errors = isObject(body) ? errorsOf(body.status) : undefined;
        throw refusalOf({ status, errors, atRoot: request.method === "GET" }, secretForms);
      }
      if (!isJson(contentType)) throw notIris();
      if (text.includes(credential)) throw new IrisError("connection", HOLDS_CREDENTIAL, { unsettled: true });
      return read(text);
    } catch (error) {
      throw worded(error, bounds);
    }
  };

  const queryOver =
    (transport: typeof work): Client["query"] =>
    ({ sql, parameters = [], max }, bounds) => {
      if (!Number.isSafeInteger(max) || max < 1) throw new TypeError("the most rows is a whole number from 1");
      const route = `${path}/v${API_VERSION}/${encodeURIComponent(namespace)}/action/query`;
      const url = endpointUrl(origin, route, configError, new URLSearchParams({ positional: "1", max: String(max) }));
      const body = JSON.stringify({ query: sql, parameters });
      return send(transport, { method: "POST", url, body }, bounds, (text) => {
        const answer = readAnswer(text);
        if (!("errors" in answer)) return answer.sets;
        throw failureOf(answer.errors[0] ?? { words: "", number: undefined }, secretForms);
      });
    };

  return {
    root: (bounds) =>
      send(
        work,
        { method: "GET", url: endpointUrl(origin, `${path}/`, configError) },
        { ...bounds, maxMiB: MAX_ROOT_MIB },
        (text) => text,
      ),
    query: queryOver(work),
    queryForStop: queryOver(stops),
    close() {
      closed = true;
      work.close();
      stops.close();
    },
  };
}
