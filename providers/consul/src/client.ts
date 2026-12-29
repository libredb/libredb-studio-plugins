/**
 * The only module that sends a request. It takes a request of the closed table by name (requests.ts) and sends it over
 * the SDK's byte transport: never a redirect followed, never the same request twice. On a connection that may not
 * write it refuses every request the table marks as a write, behind the gate the editor's commands pass first
 * (write-policy.ts).
 *
 * An answer is bounded in bytes, values, depth and time before it is parsed. The token ends here: no other module holds
 * the header it is sent in, and an answer that repeats it is not handed on.
 *
 * A write is not sent once its run was stopped or its session closed, also where its connection is still being made. One
 * that was sent is not broken off by the stop: the server carries it out whoever waits. So its answer is waited for a
 * while longer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  type ByteResponse,
  type ByteTransport,
  createByteTransport,
  neverSent,
  type TransportConnectionOptions,
} from "@libredb/provider-sdk/net";
import { MAX_DEPTH, MAX_PARTS, memberOf, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { ConsulError, holdsToken, notConsul, unsent, unsettled } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { type ConsulRequest, factsOf, targetOf } from "./requests";
import { tlsRefusal } from "./tls-failure";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Reads open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
/** The most one answer may hold. */
export const MAX_ANSWER_MIB = 32;
/** How long the answer to a write that was sent is still waited for once its run was stopped. */
const AFTER_STOP_MS = 5_000;

const TOKEN_HEADER = "x-consul-token";
const FILTERED_HEADER = "x-consul-results-filtered-by-acls";
const POLICY_HEADER = "x-consul-default-acl-policy";

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** Whether an answer holds everything asked for, as far as the server says it. */
export type Whole = "yes" | "no" | "unknown";

export interface Answer {
  /** The answer's JSON. */
  readonly body: unknown;
  /** The length of the answer's text. */
  readonly bytes: number;
  /** Its values, members and lists together. */
  readonly parts: number;
  readonly whole: Whole;
  /** What the agent does without a rule, `allow` or `deny`, where it says so. */
  readonly defaultPolicy: string | undefined;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ConsulRequest) => Promise<Answer>;

export interface Client {
  send(request: ConsulRequest, bounds: RequestBounds): Promise<Answer>;
  /** A text of the server's as the package may show it: whole, or a fixed sentence in its place. */
  shows(text: string): string;
  close(): void;
}

const NAMES_REMEDY = "Name a longer prefix, or list one level with kv get -keys.";
const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const NAMES_TOO_LARGE = `The names are larger than ${MAX_ANSWER_MIB} MiB, the most one request may take. ${NAMES_REMEDY}`;
const TOO_MANY = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_MANY_NAMES = `There are more than ${MAX_PARTS.toLocaleString("en-US")} names, the most one request may take. ${NAMES_REMEDY}`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const LOOK_AT = "Check Host, Port and the network path.";
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const SESSION_CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the ACL token goes nowhere else. Enter the final address as Host and Port.";
/** The shortest token an answer is searched for: ordinary answers would hold a shorter one by chance. */
const MIN_SEARCHED = 16;
/** Failures of a dial: no request was on its way. */
const NOT_DIALLED: ReadonlySet<string | undefined> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/** The base64 every value that holds `text` behind `offset` more bytes has, without the characters others touch. */
function base64Within(text: string, offset: number): string {
  const length = Buffer.byteLength(text, "utf8") + offset;
  const written = Buffer.concat([Buffer.alloc(offset), Buffer.from(text, "utf8")]).toString("base64");
  return written.slice([0, 2, 3][offset], Math.floor((length * 8) / 6));
}

/** What an answer is searched for: the token as it is, as JSON writes it, and as the base64 of a value holds it. */
function searchedForms(token: string): readonly string[] {
  if (token.length < MIN_SEARCHED) return [];
  const escaped = JSON.stringify(token).slice(1, -1);
  return [...new Set([token, escaped, ...[0, 1, 2].map((offset) => base64Within(token, offset))])];
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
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

/** The first value of a header among those of an answer. */
const headerOf = ({ headers }: ByteResponse, name: string): string | undefined =>
  headers.find(([each]) => each === name)?.[1];

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress, readOnly: boolean): Client {
  const { origin, tls, token, datacenter, secretForms } = options;
  const connection: TransportConnectionOptions = {
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: { "user-agent": "LibreDB-Studio", accept: "application/json" },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
  };
  const transportOf = (maxSockets: number): ByteTransport =>
    createByteTransport({
      ...connection,
      maxSockets,
      writeMethods: ["PUT"],
      responseHeaders: { names: [FILTERED_HEADER, POLICY_HEADER] },
      ...(token === "" ? {} : { signer: { headerNames: [TOKEN_HEADER], sign: () => ({ [TOKEN_HEADER]: token }) } }),
    });
  const reading = transportOf(MAX_IN_FLIGHT);
  /** The transports of the writes that are out: each has its own, so it waits for no socket of the reads. */
  const writing = new Set<ByteTransport>();
  const searched = searchedForms(token);
  /** Fires as the session closes, before its transports do: a write that was not sent then never is. */
  const closing = new AbortController();

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, request: ConsulRequest, timeoutMs: number): ConsulError {
    const { writes } = factsOf(request);
    const { failureKind, code } = failure;
    const closed = closing.signal.aborted;
    const reason = `${quotedText(failure.message, secretForms).replace(/\.$/, "")}. ${LOOK_AT}`;
    const handshake = tls === null || code === undefined ? undefined : tlsRefusal(code, tls.cert !== undefined);
    if (handshake !== undefined && (handshake.beforeSend || !writes)) {
      return unsent(handshake.kind, handshake.sentence, writes);
    }
    switch (failureKind) {
      case "timeout":
        return neverSent(failure)
          ? unsent("timeout", `The request could not be sent within ${seconds(timeoutMs)}. ${LOOK_AT}`, writes)
          : unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
      case "aborted":
        if (neverSent(failure))
          return unsent(closed ? "connection" : "cancelled", closed ? SESSION_CLOSED : CANCELLED, writes);
        return closed ? unsettled("connection", CLOSED_MEANWHILE, writes) : unsettled("cancelled", CANCELLED, writes);
      case "too-large":
        return unsettled("byte-budget-refusal", request.name === "names" ? NAMES_TOO_LARGE : TOO_LARGE, writes);
      case "redirect":
        return unsettled("connection", REDIRECTED, writes);
      case "unreachable":
        return unsent("connection", reason, writes);
      default:
        return NOT_DIALLED.has(code) ? unsent("connection", reason, writes) : unsettled("connection", reason, writes);
    }
  }

  /** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
  function parsed(text: string, request: ConsulRequest): { readonly body: unknown; readonly parts: number } {
    const { over, parts } = scan(text);
    if (over !== undefined) {
      const many = request.name === "names" ? TOO_MANY_NAMES : TOO_MANY;
      throw unsettled("byte-budget-refusal", over === "parts" ? many : TOO_DEEP, factsOf(request).writes);
    }
    try {
      // A list of names holds no number, and there may be a million of them.
      return { body: request.name === "names" ? JSON.parse(text) : parseExact(text), parts };
    } catch {
      return { body: undefined, parts };
    }
  }

  function answerOf(response: ByteResponse, request: ConsulRequest): Answer {
    const { writes, statuses } = factsOf(request);
    const { status, contentEncoding, bytes } = response;
    if (contentEncoding !== null && contentEncoding !== "identity") throw notConsul(writes);
    const text = bytes.toString("utf8");
    const { body, parts } =
      request.name === "names" && status === 404 && text === "" ? { body: [], parts: 0 } : parsed(text, request);
    if (!statuses.includes(status) || (body === undefined && status !== 200) || (status === 404 && text !== "")) {
      throw refusalOf({ status, text, body }, request, { datacenter, secretForms });
    }
    if (body === undefined) throw notConsul(writes);
    // An escape hides a text from the search, and the parse has undone it.
    const plain = searched.length > 0 && /\\[u/]/.test(text) ? JSON.stringify(body) : text;
    if (searched.some((form) => plain.includes(form))) throw holdsToken(writes);
    const defaultPolicy = headerOf(response, POLICY_HEADER);
    const filtered = headerOf(response, FILTERED_HEADER) === "true" || memberOf(body, "ResultsFilteredByACLs") === true;
    const unsaid = token === "" && defaultPolicy === "deny";
    return { body, parts, bytes: bytes.length, defaultPolicy, whole: filtered ? "no" : unsaid ? "unknown" : "yes" };
  }

  /** `stop` ends a read at any time, and a write only until it is sent; `end` ends both. */
  async function ask(request: ConsulRequest, stop: AbortSignal, end: AbortSignal): Promise<ByteResponse> {
    const { method, writes } = factsOf(request);
    const { path, query, body } = targetOf(request, datacenter);
    const sent = {
      method,
      target: { path, query },
      ...(body === undefined ? {} : { body: { bytes: Buffer.from(body, "utf8"), contentType: "application/json" } }),
      maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
    };
    if (!writes) return reading.request({ ...sent, signal: AbortSignal.any([stop, end]) });
    const own = transportOf(1);
    writing.add(own);
    try {
      return await own.request({ ...sent, signal: end, signalUntilSent: AbortSignal.any([stop, closing.signal]) });
    } finally {
      writing.delete(own);
      own.close();
    }
  }

  return {
    shows: (text) => quotedText(text, secretForms),
    async send(request, { signal, timeoutMs }) {
      const { writes } = factsOf(request);
      if (writes && readOnly) throw new Error(`The request ${request.name} writes, and this connection is read-only.`);
      if (closing.signal.aborted) throw unsent("connection", SESSION_CLOSED, writes);
      if (timeoutMs <= 0) throw unsent("timeout", NO_TIME, writes);
      const late = AbortSignal.timeout(timeoutMs);
      const waited = whileAfter(signal);
      try {
        return answerOf(await ask(request, signal, AbortSignal.any([waited.signal, late])), request);
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        throw worded(error, request, timeoutMs);
      } finally {
        waited.end();
      }
    },
    close() {
      closing.abort();
      reading.close();
      for (const own of writing) own.close();
    },
  };
}
