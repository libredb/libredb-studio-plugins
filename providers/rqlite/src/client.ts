/**
 * The only module that sends a request, over the SDK's text transport: one of the four requests below, never a redirect
 * followed, never the same request twice. A connection that may not write is refused the write here once more, behind
 * the gate each statement passes first (read-only.ts).
 *
 * A write that was sent is carried out whoever waits for it, so a stop ends it only until then. Behind that the stop
 * waits a while for the answer, which says what became of it.
 *
 * An answer is bounded in bytes and in what it holds before it is parsed. The password ends here: no other module holds
 * the header it is sent in, and an answer that repeats it is not handed on.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent } from "@libredb/provider-sdk/net";
import { jsonOf, type Outcome, outcomesOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, notRqlite, RqliteError, toldOfWrite, unsent, unsettled } from "./errors";
import { nodeRefusal, type Purpose, quotedText, refusalOf, statementRefused } from "./refusals";
import type { Statement } from "./texts";
import { tlsRefusal } from "./tls-failure";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

export type RqliteRequest =
  | { readonly route: "read"; readonly statements: readonly Statement[] }
  | { readonly route: "write"; readonly statement: Statement }
  | { readonly route: "status" }
  | { readonly route: "nodes" };

/** Every address the package sends to. `redirect`, `queue`, `transaction` and `retries` are never asked for. */
const PATHS = Object.freeze({ read: "/db/query", write: "/db/execute", status: "/status", nodes: "/nodes" });
const PURPOSES: Readonly<Record<RqliteRequest["route"], Purpose>> = Object.freeze({
  read: "read",
  write: "write",
  status: "status",
  nodes: "status",
});

/** Requests open at once; a further one waits inside its own time. A write has places of its own. */
const MAX_READS = 6;
const MAX_WRITES = 2;
const MAX_ANSWER_MIB = 16;
/** How much longer the node waits for the leader's answer to a write than the run does. */
const LEADER_MS = 5_000;
/** How long the node waits for a silent one of its cluster: it waits the whole time it is given. */
const SILENT_MS = 1_000;
const VERSION_HEADER = "x-rqlite-version";

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take. Ask for fewer rows or columns.`;
const NO_TIME = "No time was left to send the request.";
const LOOK_AT = "Check Host, Port and the network path.";
const CANCELLED = "The request was cancelled.";
const CLOSED = "The connection was closed.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL = "The answer repeats the sign-in of this connection, so it is not shown.";

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** How long the answer to a write that was sent is still waited for behind either. */
  readonly graceMs?: () => number;
}

export interface Answer {
  /** What each statement came to, in the order they were sent. */
  readonly outcomes: readonly Outcome[];
  /** The answer's JSON. */
  readonly body: unknown;
  /** What the server calls its version. */
  readonly version: string;
  /** The length of the answer's text. */
  readonly length: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: RqliteRequest) => Promise<Answer>;

export interface Client {
  send(request: RqliteRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** Fires a while after `signal` does, with its reason; `end` lets go of it. */
function whileAfter(signal: AbortSignal, ms: () => number): { readonly signal: AbortSignal; end(): void } {
  const later = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (): void => {
    timer = setTimeout(() => later.abort(signal.reason), Math.max(0, ms()));
  };
  if (signal.aborted) wait();
  else signal.addEventListener("abort", wait, { once: true });
  return {
    signal: later.signal,
    end() {
      clearTimeout(timer);
      signal.removeEventListener("abort", wait);
    },
  };
}

function statementsOf(request: RqliteRequest): readonly Statement[] {
  if (request.route === "read") return request.statements;
  return request.route === "write" ? [request.statement] : [];
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress, readOnly: boolean): Client {
  const { origin, tls, authorization, secretForms } = options;
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: {
        "user-agent": "LibreDB-Studio",
        accept: "application/json",
        ...(authorization === undefined ? {} : { authorization }),
      },
      responseHeaderNames: [VERSION_HEADER] as const,
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [reads, writes] = [transportOf(MAX_READS), transportOf(MAX_WRITES)];
  const credential = authorization?.slice("Basic ".length);
  /** Fires as the session closes, before its transports do: a write that was not sent then never is. */
  const closing = new AbortController();

  function urlOf({ route }: RqliteRequest, timeoutMs: number): string {
    // Rounded down, so the server never has longer than the run.
    const ms = Math.max(1, Math.floor(timeoutMs));
    const params: Readonly<Record<RqliteRequest["route"], Record<string, string>>> = {
      read: { level: "weak", blob_array: "", db_timeout: `${ms}ms`, timeout: `${ms}ms` },
      write: { blob_array: "", timeout: `${ms + LEADER_MS}ms` },
      status: {},
      nodes: { ver: "2", nonvoters: "", timeout: `${Math.min(ms, SILENT_MS)}ms` },
    };
    return endpointUrl(origin, PATHS[route], configError, new URLSearchParams(params[route]));
  }

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, timeoutMs: number): RqliteError {
    const { failureKind, code } = failure;
    const reason = `${asSentence(quotedText(failure.message, secretForms))} ${LOOK_AT}`;
    const handshake = tls === null || code === undefined ? undefined : tlsRefusal(code, tls.cert !== undefined);
    if (handshake !== undefined) return handshake;
    switch (failureKind) {
      case "timeout":
        return neverSent(failure)
          ? unsent("timeout", `The request could not be sent within ${seconds(timeoutMs)}. ${LOOK_AT}`)
          : unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
      case "aborted": {
        const settle = neverSent(failure) ? unsent : unsettled;
        return closing.signal.aborted ? settle("connection", CLOSED) : settle("cancelled", CANCELLED);
      }
      case "too-large":
        return unsettled("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return unsettled("connection", REDIRECTED);
      case "unreachable":
        return unsent("connection", reason);
      default:
        return (failure.ofDial ? unsent : unsettled)("connection", reason);
    }
  }

  async function ask(request: RqliteRequest, { signal, timeoutMs, graceMs = () => 0 }: RequestBounds): Promise<Answer> {
    if (closing.signal.aborted) throw unsent("connection", CLOSED);
    if (timeoutMs <= 0) throw unsent("timeout", NO_TIME);
    const statements = statementsOf(request);
    const sent = statements.length === 0 ? undefined : JSON.stringify(statements);
    const writing = request.route === "write";
    const stop = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs)), closing.signal]);
    const later = whileAfter(stop, graceMs);
    try {
      const { status, text, headers } = await (writing ? writes : reads).request({
        method: sent === undefined ? "GET" : "POST",
        url: urlOf(request, timeoutMs),
        ...(sent === undefined ? {} : { body: sent }),
        ...(writing ? { signal: later.signal, signalUntilSent: stop } : { signal: stop }),
        maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
      });
      const version = headers[VERSION_HEADER];
      if (status !== 200) {
        const refusal = { status, text, ofRqlite: version !== null };
        throw refusalOf(refusal, PURPOSES[request.route], { secretForms, signsIn: authorization !== undefined });
      }
      if (version === null) throw notRqlite();
      const body = jsonOf(text);
      const refused = nodeRefusal(body, secretForms);
      if (refused !== undefined) throw refused;
      if (body === undefined) throw notRqlite();
      const outcomes =
        sent === undefined ? [] : outcomesOf(body, statements.length, (words) => statementRefused(words, secretForms));
      if (credential !== undefined && text.includes(credential)) throw unsettled("connection", HOLDS_CREDENTIAL);
      return { outcomes, body, version, length: text.length };
    } catch (error) {
      if (error instanceof TransportFailure) throw worded(error, timeoutMs);
      throw error;
    } finally {
      later.end();
    }
  }

  return {
    async send(request, bounds) {
      if (request.route !== "write") return ask(request, bounds);
      if (readOnly) throw new Error("A write was handed to a connection that is read-only.");
      try {
        return await ask(request, bounds);
      } catch (error) {
        throw error instanceof RqliteError ? toldOfWrite(error) : error;
      }
    },
    close() {
      closing.abort();
      reads.close();
      writes.close();
    },
  };
}
