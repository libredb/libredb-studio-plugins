/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's transports: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The key ends here: no other module holds
 * the header it is sent in.
 *
 * A write is not sent once its run was stopped, and one that was sent is not broken off by the stop: the server carries
 * it out whoever waits, and only its answer names the task that does. So the answer is waited for a while longer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  type ByteTransport,
  createByteTransport,
  createTextTransport,
  endpointUrl,
  neverSent,
  type TransportConnectionOptions,
} from "@libredb/provider-sdk/net";
import { MAX_DEPTH, MAX_PARTS, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import {
  asSentence,
  configError,
  holdsKey,
  MeilisearchError,
  notMeilisearch,
  sessionClosed,
  unsent,
  unsettled,
} from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { type MeilisearchRequest, routeOf, targetOf } from "./routes";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
export const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
/** How long the answer to a write that was sent is still waited for once its run was stopped. */
const AFTER_STOP_MS = 5_000;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** Whether it goes over sockets of its own, so it waits for none of the others. */
  readonly aside?: boolean;
}

export interface Answer {
  /** The answer's JSON. */
  readonly body: unknown;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
  /** About what the parsed answer takes in memory, which is many times its text where its values are small. */
  readonly weight: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: MeilisearchRequest) => Promise<Answer>;

export interface Client {
  send(request: MeilisearchRequest, bounds: RequestBounds): Promise<Answer>;
  /** A text of the server's as the package may show it: whole, or a fixed sentence in its place. */
  shows(text: string): string;
  close(): void;
}

const TOO_LARGE = (mib: number) => `The answer is larger than ${mib} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the API key goes nowhere else. Enter the final address as Host and Port.";
/** The shortest key an answer is searched for: ordinary documents would hold a shorter one by chance. */
const MIN_SEARCHED = 16;
/** What one value of an answer takes in memory beside its text: a key and a value of a map, with room to spare. */
const PART_BYTES = 64;

/** `sentence`, and what else there is to say. */
const and = (sentence: string, more: string | undefined): string =>
  more === undefined ? sentence : `${sentence} ${more}`;

/** What an answer is searched for: the key as it is, as JSON writes it and as an address does. */
function searchedForms(key: string): readonly string[] {
  if (key.length < MIN_SEARCHED) return [];
  const escaped = JSON.stringify(key).slice(1, -1);
  const encoded = encodeURIComponent(key);
  const lower = encoded.replaceAll(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase());
  return [...new Set([key, escaped, escaped.replaceAll("/", "\\/"), encoded, lower])];
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  { route, remedy, maxMib = MAX_ANSWER_MIB }: MeilisearchRequest,
  { timeoutMs, closed, forms }: { timeoutMs: number; closed: boolean; forms: readonly string[] },
): MeilisearchError {
  const { writes = false } = routeOf(route);
  const reason = asSentence(quotedText(failure.message, forms));
  switch (failure.failureKind) {
    case "timeout":
      return neverSent(failure)
        ? unsent("timeout", NO_TIME, writes)
        : unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
    case "aborted":
      if (neverSent(failure)) return unsent("cancelled", CANCELLED, writes);
      return closed ? unsettled("connection", CLOSED_MEANWHILE, writes) : unsettled("cancelled", CANCELLED, writes);
    case "too-large":
      return unsettled("byte-budget-refusal", and(TOO_LARGE(maxMib), remedy), writes);
    case "redirect":
      return unsettled("connection", REDIRECTED, writes);
    case "tls":
      return new MeilisearchError(
        "connection",
        `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new MeilisearchError("connection", `${reason} Check Host, Port and the network path.`);
    default:
      return unsettled("connection", `${reason} Check Host, Port and the network path.`, writes);
  }
}

/** Fires a while after `signal` does, with its reason; `end` lets go of it. */
function whileAfter(signal: AbortSignal): { readonly signal: AbortSignal; end(): void } {
  const later = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (): void => {
    timer = setTimeout(() => later.abort(signal.reason), AFTER_STOP_MS);
  };
  signal.addEventListener("abort", wait, { once: true });
  return {
    signal: later.signal,
    end() {
      clearTimeout(timer);
      signal.removeEventListener("abort", wait);
    },
  };
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, key, secretForms } = options;
  const authorization = `Bearer ${key}`;
  const connection: TransportConnectionOptions = {
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: { "user-agent": "LibreDB-Studio", accept: "application/json" },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
  };
  const textTransport = () =>
    createTextTransport({
      ...connection,
      headers: { ...connection.headers, ...(key === "" ? {} : { authorization }) },
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const transport = textTransport();
  const besides = textTransport();
  /** The transports of the updates that are out. */
  const putting = new Set<ByteTransport>();
  const searched = searchedForms(key);
  let closed = false;

  /** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
  function parsed(text: string, { route, remedy }: MeilisearchRequest): { readonly body: unknown; parts: number } {
    const { over, parts } = scan(text);
    if (over !== undefined) {
      const sentence = and(over === "parts" ? TOO_MANY_PARTS : TOO_DEEP, remedy);
      throw unsettled("byte-budget-refusal", sentence, routeOf(route).writes === true);
    }
    try {
      return { body: parseExact(text), parts };
    } catch {
      return { body: undefined, parts };
    }
  }

  /**
   * Puts `body`. The text transport sends no PUT, and the one that does cannot hold back a request that waits for a
   * socket, so each has a transport of its own and none waits.
   */
  async function put(path: string, body: string, bounds: { signal: AbortSignal; maxResponseBytes: number }) {
    const own = createByteTransport({
      ...connection,
      maxSockets: 1,
      writeMethods: ["PUT"],
      ...(key === "" ? {} : { signer: { headerNames: ["authorization"], sign: () => ({ authorization }) } }),
    });
    putting.add(own);
    try {
      const { status, contentEncoding, bytes } = await own.request({
        method: "PUT",
        target: { path, query: "" },
        body: { bytes: Buffer.from(body, "utf8"), contentType: "application/json" },
        ...bounds,
      });
      if (contentEncoding !== null && contentEncoding !== "identity") throw notMeilisearch(true);
      return { status, text: bytes.toString("utf8") };
    } finally {
      putting.delete(own);
      own.close();
    }
  }

  return {
    shows: (text) => quotedText(text, secretForms),
    async send(request, { signal, timeoutMs, aside = false }) {
      const { method, writes = false, status: expected } = routeOf(request.route);
      const { path, params } = targetOf(request);
      const url = endpointUrl(origin, path, configError, params);
      if (closed) throw sessionClosed();
      if (signal.aborted) throw unsent("cancelled", CANCELLED, writes);
      if (timeoutMs <= 0) throw unsent("timeout", NO_TIME, writes);
      const late = AbortSignal.timeout(timeoutMs);
      const stopped = writes ? whileAfter(signal) : { signal, end: () => undefined };
      const bounds = {
        signal: AbortSignal.any([stopped.signal, late]),
        maxResponseBytes: (request.maxMib ?? MAX_ANSWER_MIB) * 1_048_576,
      };
      try {
        const { status, text } =
          method === "PUT"
            ? await put(path, request.body ?? "", bounds)
            : await (aside ? besides : transport).request({
                method,
                url,
                ...(request.body === undefined ? {} : { body: request.body }),
                ...bounds,
                ...(writes ? { signalUntilSent: signal } : {}),
              });
        const { body, parts } = parsed(text, request);
        if (status !== expected) throw refusalOf(status, body, { request, secretForms });
        if (body === undefined) throw notMeilisearch(writes);
        // An escape hides a text from the search, and the parse has undone it.
        const plain = searched.length > 0 && /\\[u/]/.test(text) ? JSON.stringify(body) : text;
        if (searched.some((form) => plain.includes(form))) throw holdsKey(writes);
        const bytes = Buffer.byteLength(text, "utf8");
        return { body, bytes, weight: bytes + parts * PART_BYTES };
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        throw worded(error, request, { timeoutMs, closed, forms: secretForms });
      } finally {
        stopped.end();
      }
    },
    close() {
      closed = true;
      transport.close();
      besides.close();
      for (const own of putting) own.close();
    },
  };
}
