/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it with GET
 * over the SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password and the tenant end here: no
 * other module holds the headers they are sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, isObject, refusesParse, textsOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, LokiError, notLoki } from "./errors";
import { refusalOf } from "./refusals";
import { type ApiRequest, routeOf, targetOf } from "./routes";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
const MAX_WARNINGS = 10;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

export interface Answer {
  /** What the answer holds: its `data`, or the whole object where the route has no envelope. */
  readonly data: unknown;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** What the server had to say beside it, as it may be shown. */
  readonly warnings: readonly string[];
}

/** Sends one request within the time and the signal of the call it is for, or within `atMostMs` where that is less. */
export type Send = (request: ApiRequest, atMostMs?: number) => Promise<Answer>;

export interface Client {
  send(request: ApiRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const FEWER_LINES = " Read fewer lines with limit, or a shorter range.";
const FEWER_SERIES = " Write a longer step, or take fewer series with sum by.";
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of Loki does.`;
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const NO_TIME = "No time was left to send the request.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host, Port and Path prefix.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the password or token this connection signs in with, so it is not shown.";

/** What makes the answer to a request smaller: lines are asked for in a direction, and a list of the tree takes nothing. */
function askForLess({ route, params = {} }: ApiRequest): string {
  if (route !== "query" && route !== "queryRange") return "";
  return params.direction === undefined ? FEWER_SERIES : FEWER_LINES;
}

/** The JSON of a success. */
function parsed(text: string, request: ApiRequest): unknown {
  const refused = refusesParse(text);
  if (refused === "parts") throw new LokiError("byte-budget-refusal", `${TOO_MANY_PARTS}${askForLess(request)}`);
  if (refused !== null) throw new LokiError("byte-budget-refusal", TOO_DEEP);
  try {
    return JSON.parse(text);
  } catch {
    throw notLoki();
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/** What is said of a call whose time ended, also where that was before its last request went out. */
const notWithin = (callMs: number) => `The server did not answer within ${seconds(callMs)}.`;

interface Sent {
  readonly request: ApiRequest;
  readonly callMs: number;
  readonly overTls: boolean;
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, { request, callMs, overTls }: Sent, forms: readonly string[]): LokiError {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return new LokiError("timeout", notWithin(callMs));
    case "aborted":
      return new LokiError("cancelled", CANCELLED);
    case "too-large":
      return new LokiError("byte-budget-refusal", `${TOO_LARGE}${askForLess(request)}`);
    case "redirect":
      return new LokiError("connection", REDIRECTED);
    case "tls":
      return new LokiError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new LokiError(
        "connection",
        `${reason}. Check Host, Port and the network path${overTls ? "" : ", and whether the port speaks TLS"}.`,
      );
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, basePath, tenant, authorization, secretForms, withheld } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      ...(tenant === undefined ? {} : { "x-scope-orgid": tenant }),
      ...(authorization === undefined ? {} : { authorization }),
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  let closed = false;

  return {
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      const { path, params } = targetOf(request);
      const url = endpointUrl(origin, `${basePath}${path}`, configError, params);
      if (closed) throw new LokiError("connection", CLOSED);
      if (signal.aborted) throw new LokiError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new LokiError("timeout", callMs > 0 ? notWithin(callMs) : NO_TIME);
      try {
        const { status, contentType, text } = await transport.request({
          method: "GET",
          url,
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const { route } = request;
        if (status !== 200) throw refusalOf({ status, contentType, text }, { route, basePath, secretForms });
        if (withheld.some((form) => text.includes(form))) throw new LokiError("connection", HOLDS_CREDENTIAL);
        const body = parsed(text, request);
        const { bare = false } = routeOf(route);
        if (!isObject(body) || (!bare && body.status !== "success")) throw notLoki();
        const warnings = bare ? [] : textsOf(body.warnings).slice(0, MAX_WARNINGS);
        return {
          data: bare ? body : body.data,
          bytes: Buffer.byteLength(text, "utf8"),
          warnings: warnings.map((each) => serverText(each, secretForms)),
        };
      } catch (error) {
        throw error instanceof TransportFailure
          ? worded(error, { request, callMs, overTls: tls !== null }, secretForms)
          : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
