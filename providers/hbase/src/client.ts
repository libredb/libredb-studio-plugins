/**
 * The only module that sends a request. It takes a request of the closed table by name (requests.ts) and sends it over
 * the SDK's text transport: never a redirect followed, never the same request twice. On a connection that may not
 * write it refuses every request the table marks as a write, behind the gate the editor's commands pass first
 * (write-policy.ts).
 *
 * An answer is bounded in bytes, values, depth and time before it is parsed. The password ends here: no other module
 * holds the header it is sent in.
 *
 * A write is not sent once its run was stopped or its session closed, also where its connection is still being made. One
 * that was sent is not broken off by the stop: the server carries it out whoever waits. So its answer is waited for a
 * while longer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextTransport } from "@libredb/provider-sdk/net";
import { MAX_DEPTH, MAX_PARTS, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, HBaseError, notHBase, refusedBeforeSend, unsettled, unwritten } from "./errors";
import { refusalOf } from "./refusals";
import { fits, type HBaseRequest, targetOf, writesOf } from "./requests";
import { tlsRefusal } from "./tls-failure";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Reads open at once; a further one waits inside its own time bound. */
export const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
/** How long the answer to a write that was sent is still waited for once its run was stopped. */
const AFTER_STOP_MS = 5_000;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface Answer {
  /** The answer's JSON, or undefined for a write, which has none. */
  readonly body: unknown;
  /** The length of the answer's text. */
  readonly bytes: number;
  /** Its values, members and lists together. */
  readonly parts: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: HBaseRequest) => Promise<Answer>;

export interface Client {
  send(request: HBaseRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const TOO_LONG = "The names are too long for the address of one request. Name fewer columns, or shorter rows.";
const NOT_HTTP = "The server does not answer in HTTP on this port. Where it speaks TLS, choose an SSL mode.";
const NO_TIME = "No time was left to send the request.";
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const SESSION_CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
/** Failures of a dial: no request was on its way. */
const NOT_DIALLED: ReadonlySet<string | undefined> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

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

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress, readOnly: boolean): Client {
  const { origin, tls, basePath, authorization } = options;
  const transportOf = (maxSockets: number): TextTransport =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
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
  const reading = transportOf(MAX_IN_FLIGHT);
  /**
   * The transports of the writes that are out. Each write has its own: it waits for no socket of the reads, and its
   * connection is new, so none the server has meanwhile closed leaves open whether it arrived.
   */
  const writing = new Set<TextTransport>();
  /** Fires as the session closes, before its transports do: a write that was not sent then never is. */
  const closing = new AbortController();

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, writes: boolean, timeoutMs: number): HBaseError {
    const { failureKind, code } = failure;
    const closed = closing.signal.aborted;
    const isHttp = tls !== null || code?.startsWith("HPE_") !== true;
    const reason = isHttp ? `${failure.message}. Check Host, Port and the network path.` : NOT_HTTP;
    const handshake = tls === null || code === undefined ? undefined : tlsRefusal(code, tls.cert !== undefined);
    if (handshake !== undefined && (handshake.ofCertificate || !writes)) {
      return unwritten(handshake.kind, handshake.sentence, writes);
    }
    switch (failureKind) {
      case "timeout":
        return neverSent(failure)
          ? unwritten("timeout", NO_TIME, writes)
          : unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
      case "aborted":
        if (neverSent(failure)) {
          return unwritten(closed ? "connection" : "cancelled", closed ? SESSION_CLOSED : CANCELLED, writes);
        }
        return closed ? unsettled("connection", CLOSED_MEANWHILE, writes) : unsettled("cancelled", CANCELLED, writes);
      case "too-large":
        return unsettled("byte-budget-refusal", TOO_LARGE, writes);
      case "redirect":
        return unsettled("connection", REDIRECTED, writes);
      case "encoding":
        return notHBase(writes);
      case "unreachable":
        return unwritten("connection", reason, writes);
      default:
        return NOT_DIALLED.has(code)
          ? unwritten("connection", reason, writes)
          : unsettled("connection", reason, writes);
    }
  }

  /** The JSON of a read's answer. */
  function parsed(text: string): Pick<Answer, "body" | "parts"> {
    const { over, parts } = scan(text);
    if (over === "depth") throw new HBaseError("connection", TOO_DEEP);
    if (over === "parts") throw new HBaseError("byte-budget-refusal", TOO_MANY);
    try {
      return { body: parseExact(text), parts };
    } catch {
      throw notHBase();
    }
  }

  /** `stop` ends a read at any time, and a write only until it is sent; `end` ends both. */
  async function ask(request: HBaseRequest, stop: AbortSignal, end: AbortSignal) {
    const { method, path, params, body } = targetOf(request);
    const sent = {
      method,
      url: endpointUrl(origin, `${basePath}${path}`, configError, params),
      ...(body === undefined ? {} : { body }),
      maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
    };
    if (!writesOf(request)) return reading.request({ ...sent, signal: AbortSignal.any([stop, end]) });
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
    async send(request, { signal, timeoutMs }) {
      const writes = writesOf(request);
      if (writes && readOnly) throw new Error(`The request ${request.name} writes, and this connection is read-only.`);
      if (!fits(request)) throw refusedBeforeSend(`${TOO_LONG} Nothing was sent.`);
      if (closing.signal.aborted) throw unwritten("connection", SESSION_CLOSED, writes);
      if (signal.aborted) throw unwritten("cancelled", CANCELLED, writes);
      if (timeoutMs <= 0) throw unwritten("timeout", NO_TIME, writes);
      const late = AbortSignal.timeout(timeoutMs);
      const waited = whileAfter(signal);
      try {
        const { status, text } = await ask(request, signal, AbortSignal.any([waited.signal, late]));
        if (status !== 200) throw refusalOf(status, text, request, authorization !== undefined);
        if (writes) {
          if (text !== "") throw notHBase(writes);
          return { body: undefined, bytes: 0, parts: 0 };
        }
        return { ...parsed(text), bytes: text.length };
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        throw worded(error, writes, timeoutMs);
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
