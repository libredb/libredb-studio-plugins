/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The key ends here: no other module holds
 * the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { isObject, type JsonObject, MAX_DEPTH, MAX_PARTS, memberOf, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, holdsKey, notTypesense, sessionClosed, TypesenseError } from "./errors";
import { searchFor } from "./held-key";
import { quotedText, refusalOf } from "./refusals";
import { routeOf, targetOf, type TypesenseRequest } from "./routes";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
export const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

export interface Answer {
  /** The answer's JSON. */
  readonly body: unknown;
  readonly bytes: number;
  /** About what the parsed answer takes in memory, which is many times its text where its values are small. */
  readonly weight: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: TypesenseRequest) => Promise<Answer>;

export interface Client {
  send(request: TypesenseRequest, bounds: RequestBounds): Promise<Answer>;
  /** A text of the server's as the package may show it: whole, or a fixed sentence in its place. */
  shows(text: string): string;
  close(): void;
}

const TOO_LARGE = (mib: number) => `The answer is larger than ${mib} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CANCELLED = "The request was cancelled. The server may still work on it for the time of the search.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the API key goes nowhere else. Enter the final address as Host and Port.";
/** What one value of an answer takes in memory beside its text: a key and a value of a map, with room to spare. */
const PART_BYTES = 64;

/** `sentence`, and what else there is to say. */
const and = (sentence: string, more: string | undefined): string =>
  more === undefined ? sentence : `${sentence} ${more}`;

/** What is said of a call whose time ended, also where that was before its last request went out. */
function notWithin(callMs: number): string {
  const count = Math.max(1, Math.round(callMs / 1_000));
  return `The server did not answer within ${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}.`;
}

interface Sent {
  readonly request: TypesenseRequest;
  readonly callMs: number;
  /** Whether the session was closed since. */
  readonly closed: boolean;
  readonly forms: readonly string[];
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, { request, callMs, closed, forms }: Sent): TypesenseError {
  const { remedy, maxMib = MAX_ANSWER_MIB } = request;
  const reason = asSentence(quotedText(failure.message, forms));
  switch (failure.failureKind) {
    case "timeout":
      return new TypesenseError("timeout", notWithin(callMs));
    case "aborted":
      return closed ? new TypesenseError("connection", CLOSED_MEANWHILE) : new TypesenseError("cancelled", CANCELLED);
    case "too-large":
      return new TypesenseError("byte-budget-refusal", and(TOO_LARGE(maxMib), remedy));
    case "redirect":
      return new TypesenseError("connection", REDIRECTED);
    case "tls":
      return new TypesenseError(
        "connection",
        `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new TypesenseError("connection", `${reason} Check Host, Port, SSL / TLS and the network path.`);
  }
}

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string, remedy: string | undefined): { readonly body: unknown; readonly parts: number } {
  const { over, parts } = scan(text);
  if (over !== undefined) {
    throw new TypesenseError("byte-budget-refusal", and(over === "parts" ? TOO_MANY_PARTS : TOO_DEEP, remedy));
  }
  try {
    return { body: parseExact(text), parts };
  } catch {
    return { body: undefined, parts };
  }
}

/**
 * The refusal inside the answer to a search, or undefined for none: the server answers several searches with one
 * status, and says of each by itself what was wrong.
 */
function refusedSearch({ results }: JsonObject): { readonly code: number; readonly error: unknown } | undefined {
  if (!Array.isArray(results)) return undefined;
  const refused: unknown = results.find((each) => memberOf(each, "code") !== undefined);
  const code = memberOf(refused, "code");
  return typeof code === "number" ? { code, error: memberOf(refused, "error") } : undefined;
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, key, secretForms: forms } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      ...(key === "" ? {} : { "x-typesense-api-key": key }),
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  const repeatsKey = searchFor(key);
  let closed = false;

  return {
    shows: (text) => quotedText(text, forms),
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      const { method } = routeOf(request.route);
      const { path, params } = targetOf(request);
      const url = endpointUrl(origin, path, configError, params);
      if (closed) throw sessionClosed();
      if (signal.aborted) throw new TypesenseError("cancelled", "The request was cancelled.");
      if (timeoutMs <= 0) throw new TypesenseError("timeout", callMs > 0 ? notWithin(callMs) : NO_TIME);
      try {
        const { status, text } = await transport.request({
          method,
          url,
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: (request.maxMib ?? MAX_ANSWER_MIB) * 1_048_576,
        });
        const { body, parts } = parsed(text, request.remedy);
        const context = { request, secretForms: forms };
        if (status !== 200) throw refusalOf(status, memberOf(body, "message"), context);
        if (body === undefined || (!isObject(body) && !Array.isArray(body))) throw notTypesense();
        if (repeatsKey(text)) throw holdsKey();
        const refused = request.route === "search" && isObject(body) ? refusedSearch(body) : undefined;
        if (refused !== undefined) throw refusalOf(refused.code, refused.error, context);
        const bytes = Buffer.byteLength(text, "utf8");
        return { body, bytes, weight: bytes + parts * PART_BYTES };
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, { request, callMs, closed, forms }) : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
