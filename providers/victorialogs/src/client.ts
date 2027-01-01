/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password and the tenant end here: no
 * other module holds the headers they are sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import {
  ANSWER_MAX_DEPTH,
  ANSWER_MAX_PARTS,
  type Fields,
  isObject,
  type JsonObject,
  refusesParse,
  textsIn,
} from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, VictoriaLogsError, notVictoriaLogs } from "./errors";
import { refusalOf } from "./refusals";
import { type ApiRequest, targetOf } from "./routes";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
/** The header that says whether an answer is of a part of the storage alone, from VictoriaLogs 1.57.0 on. */
const PARTIAL = "vl-partial-response";

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

export interface Answer {
  /** The lines or rows of a query, each by its fields. */
  readonly lines: readonly Fields[];
  /** The JSON of any other route. */
  readonly data?: JsonObject;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** Whether a part of the storage did not answer, or undefined where the server does not say. */
  readonly partial: boolean | undefined;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ApiRequest) => Promise<Answer>;

export interface Client {
  send(request: ApiRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const FEWER_LINES = " Read fewer lines with limit, or a shorter range.";
const FEWER_ROWS = " Take fewer rows with | limit, or fewer fields with | fields.";
const FEWER_SERIES = " Take fewer series with | stats by, or a longer step.";
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of VictoriaLogs does.`;
const ENDED_EARLY =
  "The server ended the answer before it was complete, as it does at its own time limit. Narrow the range or the query.";
/** The SDK's words for an answer whose end never came. */
const TRUNCATED = "The server ended the response before it was complete";
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host, Port and Path prefix.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the password or token this connection signs in with, so it is not shown.";

/** What makes the answer to a request smaller; a list of the tree takes nothing. */
function askForLess({ route, answers }: ApiRequest): string {
  if (route === "steps") return FEWER_SERIES;
  if (route !== "query") return "";
  return answers === "lines" ? FEWER_LINES : FEWER_ROWS;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw notVictoriaLogs();
  }
}

/** The lines of a query's answer: an object of JSON in each line of its text, the last one ended as the others are. */
function linesOf(text: string): readonly Fields[] {
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new VictoriaLogsError("database", ENDED_EARLY);
  return lines.map((line) => textsIn(parsed(line)));
}

/** What the text of a success holds. */
function contentOf(text: string, contentType: string | null, request: ApiRequest): Pick<Answer, "lines" | "data"> {
  const isQuery = request.route === "query";
  // An answer without a line is an empty text, which a gateway's empty page is too.
  if (isQuery && !(contentType ?? "").startsWith("application/stream+json")) throw notVictoriaLogs();
  const refused = refusesParse(text);
  if (refused === "parts") {
    throw new VictoriaLogsError("byte-budget-refusal", `${TOO_MANY_PARTS}${askForLess(request)}`);
  }
  if (refused !== null) throw new VictoriaLogsError("byte-budget-refusal", TOO_DEEP);
  if (isQuery) return { lines: linesOf(text) };
  const body = parsed(text);
  if (!isObject(body)) throw notVictoriaLogs();
  return { lines: [], data: body };
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

interface Sent {
  readonly request: ApiRequest;
  readonly callMs: number;
  readonly overTls: boolean;
}

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  { request, callMs, overTls }: Sent,
  forms: readonly string[],
): VictoriaLogsError {
  if (failure.message.startsWith(TRUNCATED)) return new VictoriaLogsError("database", ENDED_EARLY);
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return new VictoriaLogsError("timeout", `The server did not answer within ${seconds(callMs)}.`);
    case "aborted":
      return new VictoriaLogsError("cancelled", CANCELLED);
    case "too-large":
      return new VictoriaLogsError("byte-budget-refusal", `${TOO_LARGE}${askForLess(request)}`);
    case "redirect":
      return new VictoriaLogsError("connection", REDIRECTED);
    case "tls":
      return new VictoriaLogsError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new VictoriaLogsError(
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
      accept: "application/json, application/stream+json",
      ...(tenant === undefined ? {} : { accountid: tenant.account, projectid: tenant.project }),
      ...(authorization === undefined ? {} : { authorization }),
    },
    responseHeaderNames: [PARTIAL],
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  let closed = false;

  return {
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      if (closed) throw new VictoriaLogsError("connection", CLOSED);
      if (signal.aborted) throw new VictoriaLogsError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new VictoriaLogsError("timeout", "No time was left to send the request.");
      const { method, path, params } = targetOf(request, timeoutMs);
      try {
        const { status, contentType, text, headers } = await transport.request({
          method,
          url: endpointUrl(origin, `${basePath}${path}`, configError),
          ...(method === "POST" ? { form: params } : {}),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        if (status !== 200) throw refusalOf({ status, contentType, text }, { request, basePath, secretForms });
        if (withheld.some((form) => text.includes(form))) {
          throw new VictoriaLogsError("connection", HOLDS_CREDENTIAL);
        }
        const partial = headers[PARTIAL];
        return {
          ...contentOf(text, contentType, request),
          bytes: Buffer.byteLength(text, "utf8"),
          partial: partial === "true" || partial === "false" ? partial === "true" : undefined,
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
