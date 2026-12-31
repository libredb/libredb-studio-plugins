/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password ends here: no other module
 * holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, isObject, type JsonObject, parseExact, refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, notSolr, SolrError, unsettled } from "./errors";
import { refusalOf } from "./refusals";
import { routeOf, type SolrRequest, targetOf } from "./routes";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
export const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
/** How much earlier the server ends a search than the package gives up on it, so what it found still arrives. */
const SEARCH_MARGIN_MS = 500;
const MIN_SEARCH_MS = 100;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface Answer {
  readonly body: JsonObject;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** Whether the server stopped before it had looked at everything. */
  readonly partial: boolean;
}

/** A text of the server's as the package may show it: whole, or a fixed sentence in its place. */
export type Shows = (text: string) => string;

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: SolrRequest) => Promise<Answer>;

export interface Client {
  readonly shows: Shows;
  send(request: SolrRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const ASK_FOR_LESS = "Ask for fewer documents with limit, or for fewer fields with fields.";
const TOO_LARGE = (mib: number) =>
  `The answer is larger than ${mib} MiB, the most one request may take. ${ASK_FOR_LESS}`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take. ${ASK_FOR_LESS}`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, the most one request may take. Leave the nested field out with fields.`;
const CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string, writes: boolean): unknown {
  const refused = refusesParse(text);
  if (refused !== null) throw unsettled("byte-budget-refusal", refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP, writes);
  try {
    return parseExact(text);
  } catch {
    return undefined;
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  { timeoutMs, maxMib, writes }: { readonly timeoutMs: number; readonly maxMib: number; readonly writes: boolean },
  forms: readonly string[],
) {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
    case "aborted":
      return unsettled("cancelled", "The request was cancelled.", writes);
    case "too-large":
      return unsettled("byte-budget-refusal", TOO_LARGE(maxMib), writes);
    case "redirect":
      return unsettled("connection", REDIRECTED, writes);
    case "tls":
      return new SolrError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new SolrError("connection", `${reason}. Check Host, Port and the network path.`);
    default:
      return unsettled("connection", `${reason}. Check Host, Port and the network path.`, writes);
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, basePath, authorization, secretForms } = options;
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
  const credential = authorization?.slice("Basic ".length);
  let closed = false;

  return {
    shows: (text) => serverText(text, secretForms),
    async send(request, { signal, timeoutMs }) {
      const { method, writes = false } = routeOf(request.route);
      const { maxMib = MAX_ANSWER_MIB } = request;
      const { path, params } = targetOf(request, Math.max(MIN_SEARCH_MS, Math.floor(timeoutMs) - SEARCH_MARGIN_MS));
      const url = endpointUrl(origin, `${basePath}${path}`, configError, params);
      if (closed) throw new SolrError("connection", CLOSED);
      if (signal.aborted) throw new SolrError("cancelled", "The request was cancelled.");
      if (timeoutMs <= 0) throw new SolrError("timeout", "No time was left to send the request.");
      try {
        const { status, text } = await transport.request({
          method,
          url,
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: maxMib * 1_048_576,
        });
        const body = parsed(text, writes);
        if (status !== 200) throw refusalOf(status, body, { request, basePath, secretForms });
        if (!isObject(body) || !isObject(body.responseHeader)) throw notSolr(writes);
        if (credential !== undefined && text.includes(credential)) {
          throw unsettled("connection", HOLDS_CREDENTIAL, writes);
        }
        const { partialResults = false } = body.responseHeader;
        return { body, bytes: Buffer.byteLength(text, "utf8"), partial: partialResults !== false };
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, { timeoutMs, maxMib, writes }, secretForms) : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
