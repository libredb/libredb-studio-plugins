/**
 * The only module that sends a request, over the SDK's text transport: `POST /` of the operations API with one of the
 * nine bodies below, never another operation, never a redirect followed, never the same request twice. A connection
 * that may not write is refused the write here once more, behind the gate each statement passes first (read-only.ts).
 *
 * A write that was sent is carried out whoever waits for it, so a stop ends it only until then. Behind that the stop
 * waits a while for the answer, which says what became of it.
 *
 * An answer is bounded in bytes and in what it holds before it is parsed. The password ends here: no other module holds
 * the header it is sent in, and an answer that repeats it is not handed on.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent } from "@libredb/provider-sdk/net";
import { jsonOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, HarperError, toldOfWrite, notHarper, unsent, unsettled } from "./errors";
import type { ReadRole } from "./read-only";
import { quotedText, refusalOf } from "./refusals";
import type { Statement } from "./texts";
import { tlsRefusal } from "./tls-failure";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

export type HarperRequest =
  | { readonly ask: "sql"; readonly statement: Statement; readonly writes: boolean }
  /** A statement run as `role`, which a super user alone may ask for. */
  | { readonly ask: "sqlLowered"; readonly statement: Statement; readonly role: ReadRole }
  /** Without a database it is the one Harper takes for a table that a statement names alone. */
  | { readonly ask: "describeTable"; readonly database: string | undefined; readonly table: string }
  | { readonly ask: "describeAll" | "describeAllCounted" | "user" | "userLowered" | "version" | "system" };

const LOWERED_USER = { role: { permission: { super_user: false, operations: ["user_info"] } } };

/** The body of each request. An operation that is not here is never sent. */
function bodyOf(request: HarperRequest): string {
  const { ask } = request;
  switch (ask) {
    case "sql":
      return JSON.stringify({ operation: "sql", sql: request.statement });
    case "sqlLowered":
      return JSON.stringify({
        operation: "sql",
        sql: request.statement,
        impersonate: { role: { permission: request.role } },
      });
    case "describeTable":
      return JSON.stringify({
        operation: "describe_table",
        database: request.database,
        table: request.table,
        skip_record_count: true,
      });
    case "describeAll":
      return JSON.stringify({ operation: "describe_all", skip_record_count: true });
    case "describeAllCounted":
      return JSON.stringify({ operation: "describe_all" });
    case "user":
      return JSON.stringify({ operation: "user_info" });
    case "userLowered":
      return JSON.stringify({ operation: "user_info", impersonate: LOWERED_USER });
    case "version":
      return JSON.stringify({ operation: "registration_info" });
    case "system":
      // Without the list the server asks for more than this, and may look for its own address outside.
      return JSON.stringify({ operation: "system_information", attributes: ["time", "memory", "system"] });
  }
}

/** Whether the request is a SELECT. */
const isRead = (request: HarperRequest): boolean =>
  request.ask === "sqlLowered" || (request.ask === "sql" && !request.writes);

/** Requests open at once; a further one waits inside its own time. A write has places of its own. */
const MAX_READS = 6;
const MAX_WRITES = 2;
/** The most an answer may take: of a statement, and of what the package asks for itself. */
const MAX_STATEMENT_MIB = 32;
const MAX_ANSWER_MIB = 16;

const tooLarge = (mib: number): string =>
  `The answer is larger than ${mib} MiB, the most one request may take.${mib === MAX_STATEMENT_MIB ? " Ask for fewer rows or columns." : ""}`;
const NO_TIME = "No time was left to send the request.";
const LOOK_AT = "Check Host, Port and the network path.";
const MAY_SPEAK_TLS = "The port may speak TLS: then choose an SSL mode under SSL / TLS.";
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

/**
 * Sends one request within the time and the signal of the call it is for, and answers its JSON, or for a SELECT the text
 * of it, whose rows are parsed one by one (rows.ts).
 */
export type Send = (request: HarperRequest) => Promise<unknown>;

export interface Client {
  send(request: HarperRequest, bounds: RequestBounds): Promise<unknown>;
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
        "content-type": "application/json",
        authorization,
      },
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [reads, writes] = [transportOf(MAX_READS), transportOf(MAX_WRITES)];
  const credential = authorization.slice("Basic ".length);
  /** Whether the port answered a request before, so it speaks no TLS. */
  let answered = false;
  /** Fires as the session closes, before its transports do: a write that was not sent then never is. */
  const closing = new AbortController();

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, timeoutMs: number, mib: number): HarperError {
    const { failureKind, code } = failure;
    // A port that speaks TLS closes the connection on a request it cannot read, or answers it in no HTTP.
    const isCut = failure.code === "ECONNRESET" || failure.code === "HPE_INVALID_CONSTANT";
    const cut = tls === null && !answered && isCut && !neverSent(failure) ? ` ${MAY_SPEAK_TLS}` : "";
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
        return unsettled("byte-budget-refusal", tooLarge(mib));
      case "redirect":
        return unsettled("connection", REDIRECTED);
      case "unreachable":
        return unsent("connection", reason);
      default:
        return (failure.ofDial ? unsent : unsettled)("connection", reason + cut);
    }
  }

  async function ask(
    request: HarperRequest,
    { signal, timeoutMs, graceMs = () => 0 }: RequestBounds,
  ): Promise<unknown> {
    if (closing.signal.aborted) throw unsent("connection", CLOSED);
    if (timeoutMs <= 0) throw unsent("timeout", NO_TIME);
    const writing = request.ask === "sql" && request.writes;
    const mib = request.ask === "sql" || request.ask === "sqlLowered" ? MAX_STATEMENT_MIB : MAX_ANSWER_MIB;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs)), closing.signal]);
    const later = whileAfter(stop, graceMs);
    try {
      const { status, text } = await (writing ? writes : reads).request({
        method: "POST",
        url: endpointUrl(origin, "/", configError),
        body: bodyOf(request),
        ...(writing ? { signal: later.signal, signalUntilSent: stop } : { signal: stop }),
        maxResponseBytes: mib * 1_048_576,
      });
      answered = true;
      if (status !== 200) throw refusalOf(status, jsonOf(text), secretForms);
      const body = isRead(request) ? text : jsonOf(text);
      if (body === undefined) throw notHarper();
      if (text.includes(credential)) throw unsettled("connection", HOLDS_CREDENTIAL);
      return body;
    } catch (error) {
      if (error instanceof TransportFailure) throw worded(error, timeoutMs, mib);
      throw error;
    } finally {
      later.end();
    }
  }

  return {
    async send(request, bounds) {
      if (request.ask !== "sql" || !request.writes) return ask(request, bounds);
      if (readOnly) throw new Error("A write was handed to a connection that is read-only.");
      try {
        return await ask(request, bounds);
      } catch (error) {
        throw error instanceof HarperError ? toldOfWrite(error) : error;
      }
    },
    close() {
      closing.abort();
      reads.close();
      writes.close();
    },
  };
}
