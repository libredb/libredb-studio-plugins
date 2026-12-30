/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password ends here: no other module
 * holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { MAX_PARTS, parseExact, shallow } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, CouchdbError, notCouchdb, unsettled } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { type CouchRequest, routeOf, targetOf } from "./routes";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface Answer {
  readonly status: number;
  /** The answer's JSON, an object or a list. */
  readonly body: unknown;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** Whether a value nested too deep was replaced by its text. */
  readonly cut: boolean;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: CouchRequest) => Promise<Answer>;

export interface Client {
  send(request: CouchRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = (mib: number) => `The answer is larger than ${mib} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** `sentence`, and what else there is to say. */
const and = (sentence: string, more: string | undefined): string =>
  more === undefined ? sentence : `${sentence} ${more}`;

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string, { route, remedy }: CouchRequest): { readonly body: unknown; readonly cut: boolean } {
  const readable = shallow(text);
  if (readable === undefined) {
    throw unsettled("byte-budget-refusal", and(TOO_MANY_PARTS, remedy), routeOf(route).writes === true);
  }
  try {
    return { body: parseExact(readable.text), cut: readable.cut };
  } catch {
    return { body: undefined, cut: false };
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, timeoutMs: number, request: CouchRequest, forms: readonly string[]) {
  const { route, remedy, late, maxMib = MAX_ANSWER_MIB } = request;
  const { writes = false } = routeOf(route);
  const reason = asSentence(quotedText(failure.message, forms));
  switch (failure.failureKind) {
    case "timeout":
      return unsettled("timeout", and(`The server did not answer within ${seconds(timeoutMs)}.`, late), writes);
    case "aborted":
      return unsettled("cancelled", "The request was cancelled.", writes);
    case "too-large":
      return unsettled("byte-budget-refusal", and(TOO_LARGE(maxMib), remedy), writes);
    case "redirect":
      return unsettled("connection", REDIRECTED, writes);
    case "tls":
      return new CouchdbError(
        "connection",
        `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new CouchdbError("connection", `${reason} Check Host, Port and the network path.`);
    default:
      return unsettled("connection", `${reason} Check Host, Port and the network path.`, writes);
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authorization, secretForms } = options;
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
    async send(request, { signal, timeoutMs }) {
      const { method, writes = false, accepts } = routeOf(request.route);
      const { path, params } = targetOf(request);
      const url = endpointUrl(origin, path, configError, params);
      if (closed) throw new CouchdbError("connection", CLOSED);
      if (signal.aborted) throw new CouchdbError("cancelled", "The request was cancelled.");
      if (timeoutMs <= 0) throw new CouchdbError("timeout", "No time was left to send the request.");
      try {
        const { status, text } = await transport.request({
          method,
          url,
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: (request.maxMib ?? MAX_ANSWER_MIB) * 1_048_576,
        });
        const { body, cut } = parsed(text, request);
        if ((status < 200 || status > 202) && status !== accepts) {
          throw refusalOf(status, body, { request, secretForms });
        }
        if (typeof body !== "object" || body === null) throw notCouchdb(writes);
        if (credential !== undefined && text.includes(credential)) {
          throw unsettled("connection", HOLDS_CREDENTIAL, writes);
        }
        return { status, body, bytes: Buffer.byteLength(text, "utf8"), cut };
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, timeoutMs, request, secretForms) : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
