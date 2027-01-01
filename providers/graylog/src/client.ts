/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password ends here: no other
 * module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { parseAnswer } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, GraylogError } from "./errors";
import { failureOf, refusalOf } from "./refusals";
import { type ApiRequest, targetOf } from "./routes";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

export interface Answer {
  readonly data: unknown;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ApiRequest) => Promise<Answer>;

export interface Client {
  send(request: ApiRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
/** Who asks, which the server wants to read on every POST, as a page of another site cannot send it. */
const REQUESTED_BY = "LibreDB Studio";
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host, Port and Path prefix.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the password or token this connection signs in with, so it is not shown.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

const noAnswerWithin = (ms: number): string => `The server did not answer within ${seconds(ms)}.`;

/** Graylog's own port without TLS waits for the rest of what it takes for a request, and the first one meets that. */
const MAY_BE_PLAIN = " Check Host and Port, and that the port speaks TLS.";

interface Sent {
  readonly request: ApiRequest;
  readonly callMs: number;
  readonly overTls: boolean;
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, { request, callMs, overTls }: Sent, forms: readonly string[]): GraylogError {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return new GraylogError(
        "timeout",
        `${noAnswerWithin(callMs)}${overTls && request.route === "system" ? MAY_BE_PLAIN : ""}`,
      );
    case "aborted":
      return new GraylogError("cancelled", CANCELLED);
    case "too-large":
      return new GraylogError("byte-budget-refusal", `${TOO_LARGE}${request.askForLess ?? ""}`);
    case "redirect":
      return new GraylogError("connection", REDIRECTED);
    case "tls":
      return new GraylogError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new GraylogError(
        "connection",
        `${reason}. Check Host, Port and the network path${overTls ? "" : ", and whether the port speaks TLS"}.`,
      );
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, basePath, authorization, secretForms, withheld } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      "x-requested-by": REQUESTED_BY,
      authorization,
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  let closed = false;

  return {
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      const { method, path, body } = targetOf(request);
      const url = endpointUrl(origin, `${basePath}${path}`, configError);
      if (closed) throw new GraylogError("connection", CLOSED);
      if (signal.aborted) throw new GraylogError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new GraylogError("timeout", noAnswerWithin(callMs));
      try {
        const { status, contentType, text } = await transport.request({
          method,
          url,
          ...(body === undefined ? {} : { body, contentType: "application/json" }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const context = { request, basePath, secretForms };
        if (status !== 200) throw refusalOf({ status, contentType, text }, context);
        if (withheld.some((form) => text.includes(form))) throw new GraylogError("connection", HOLDS_CREDENTIAL);
        const data = parseAnswer(text, request.askForLess);
        const failure = request.route === "search" ? failureOf(data, context) : undefined;
        if (failure !== undefined) throw failure;
        return { data, bytes: Buffer.byteLength(text, "utf8") };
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
