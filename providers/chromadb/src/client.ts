/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The key or the password ends here: no other
 * module holds the header it is sent in.
 *
 * A write that waits for a socket is not sent once its run was cancelled, and one that was sent is not broken off by a
 * cancel: the server carries it out whoever waits, so its own answer says what became of it.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import type { JsonSize } from "@libredb/provider-sdk/values";
import { MAX_PARTS, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, ChromadbError, notChroma, unsettled } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { type ChromaRequest, routeOf, targetOf } from "./routes";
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
  /** The answer's JSON. */
  readonly body: unknown;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** About what the parsed answer takes in memory, which is many times its text where its values are small. */
  readonly weight: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ChromaRequest) => Promise<Answer>;

export interface Client {
  send(request: ChromaRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = (mib: number) => `The answer is larger than ${mib} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so a key or a password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the API key or the password this connection signs in with, so it is not shown.";
/** The shortest secret an answer is searched for: ordinary records would hold a shorter one by chance. */
const MIN_SEARCHED = 16;

/** `sentence`, and what else there is to say. */
const and = (sentence: string, more: string | undefined): string =>
  more === undefined ? sentence : `${sentence} ${more}`;

/** The failure of a request that was not sent. */
const unsent = (kind: "cancelled" | "timeout", message: string, writes: boolean): ChromadbError =>
  new ChromadbError(kind, writes ? `${message} Nothing was written.` : message);

/** What one value of an answer takes in memory beside its text: a key and a value of a map, with room to spare. */
const PART_BYTES = 64;

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string, over: JsonSize["over"], { route, remedy }: ChromaRequest): unknown {
  if (over === "parts") {
    throw unsettled("byte-budget-refusal", and(TOO_MANY_PARTS, remedy), routeOf(route).writes === true);
  }
  if (over === "depth") return undefined;
  try {
    return parseExact(text);
  } catch {
    return undefined;
  }
}

/** What an answer is searched for: the password and what is sent of it, as they are and as JSON writes them. */
function searchedForms({ signIn, password }: Pick<ConnectionOptions, "signIn" | "password">): readonly string[] {
  if (signIn === undefined) return [];
  const secrets = [password, signIn.value.replace(/^Basic /, "")].filter((secret) => secret.length >= MIN_SEARCHED);
  const written = secrets.flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return [secret, escaped, escaped.replaceAll("/", "\\/")];
  });
  return [...new Set(written)];
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  request: ChromaRequest,
  {
    timeoutMs,
    closed,
    forms,
  }: { readonly timeoutMs: number; readonly closed: boolean; readonly forms: readonly string[] },
): ChromadbError {
  const { route, remedy, maxMib = MAX_ANSWER_MIB } = request;
  const { writes = false } = routeOf(route);
  const reason = asSentence(quotedText(failure.message, forms));
  switch (failure.failureKind) {
    case "timeout":
      return unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
    case "aborted":
      // A cancel reaches a write only before it is sent; the close of the connection reaches it at any time.
      return writes && !closed
        ? unsent("cancelled", "The request was cancelled.", writes)
        : unsettled("cancelled", "The request was cancelled.", writes);
    case "too-large":
      return unsettled("byte-budget-refusal", and(TOO_LARGE(maxMib), remedy), writes);
    case "redirect":
      return unsettled("connection", REDIRECTED, writes);
    case "tls":
      return new ChromadbError(
        "connection",
        `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new ChromadbError("connection", `${reason} Check Host, Port and the network path.`);
    default:
      return unsettled("connection", `${reason} Check Host, Port and the network path.`, writes);
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, tenant, signIn, secretForms } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      ...(signIn === undefined ? {} : { [signIn.header]: signIn.value }),
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  const searched = searchedForms(options);
  let closed = false;

  return {
    async send(request, { signal, timeoutMs }) {
      const { method, writes = false, accepts } = routeOf(request.route);
      const { path, params } = targetOf(tenant, request);
      const url = endpointUrl(origin, path, configError, params);
      if (closed) throw new ChromadbError("connection", CLOSED);
      if (signal.aborted) throw unsent("cancelled", "The request was cancelled.", writes);
      if (timeoutMs <= 0) throw unsent("timeout", NO_TIME, writes);
      const late = AbortSignal.timeout(timeoutMs);
      // A write that waits for a socket is ended by its time first, and one that was sent only a moment later: which of
      // the two ended it says whether it was sent.
      const lateOnceSent = new AbortController();
      if (writes) late.addEventListener("abort", () => setImmediate(() => lateOnceSent.abort(late.reason)));
      try {
        const { status, text } = await transport.request({
          method,
          url,
          ...(request.body === undefined ? {} : { body: request.body }),
          ...(writes
            ? { signal: lateOnceSent.signal, signalUntilSent: AbortSignal.any([signal, late]) }
            : { signal: AbortSignal.any([signal, late]) }),
          maxResponseBytes: (request.maxMib ?? MAX_ANSWER_MIB) * 1_048_576,
        });
        const { over, parts } = scan(text);
        const body = parsed(text, over, request);
        if ((status < 200 || status > 202) && status !== accepts) {
          throw refusalOf(status, body, { request, secretForms });
        }
        if (body === undefined) throw notChroma(writes);
        // An escape hides a text from the search, and the parse has undone it.
        const plain = searched.length > 0 && text.includes("\\u") ? JSON.stringify(body) : text;
        if (searched.some((form) => plain.includes(form))) throw unsettled("connection", HOLDS_CREDENTIAL, writes);
        const bytes = Buffer.byteLength(text, "utf8");
        return { status, body, bytes, weight: bytes + parts * PART_BYTES };
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        if (writes && error.failureKind === "timeout" && !lateOnceSent.signal.aborted) {
          throw unsent("timeout", NO_TIME, writes);
        }
        throw worded(error, request, { timeoutMs, closed, forms: secretForms });
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
