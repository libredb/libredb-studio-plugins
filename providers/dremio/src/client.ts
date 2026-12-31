/**
 * The only module that sends a request. It takes an operation of the closed table by name (operations.ts) and sends it
 * to the connection's own address over the SDK's text transport: never a redirect followed, never an address of an
 * answer used, and with a credential that only this module and sign-in.ts hold.
 *
 * What is sent again: a read Dremio was too busy or not available for, or whose connection was lost, and once every
 * request Dremio refused the login of, since it reads the login before anything else. A start that got another answer,
 * or none, may have started a statement, and nothing makes two starts one job, so it is never sent twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, type RequestSigner } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, isObject, type JsonObject, refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, DremioError, isPassing } from "./errors";
import { OF_A_STATEMENT, type OperationName, OPERATIONS, pathOf } from "./operations";
import { notDremio, quoted, refusalOf } from "./refusals";
import { createTokens } from "./sign-in";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { pause, type Times, TIMES } from "./wait";

/** The most statements of a connection that run at once. */
export const MAX_STATEMENTS = 4;
/** Requests of every other kind open at once, and stops; a further one waits inside its own time bound. */
const MAX_OTHERS = 3;
const MAX_STOPS = 2;
const MAX_ANSWER_MIB = 32;

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** Ends it as `signal` does, but only until the request can be written: one that may be on its way goes on. */
  readonly untilSent?: AbortSignal;
  /** When the call it is for must have ended, in epoch milliseconds. */
  readonly deadline: number;
}

export interface DremioRequest {
  readonly operation: Exclude<OperationName, "login" | "logout">;
  /** The id of a job, or the names of a catalog entry. */
  readonly parts?: readonly string[];
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: JsonObject;
}

export interface Answer {
  /** The answer's object; an empty one where its text was asked for, or it has none. */
  readonly body: JsonObject;
  /** The text of a part of a result, which is read as it stands (results.ts). */
  readonly text: string;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: DremioRequest) => Promise<Answer>;

export interface Client {
  send(request: DremioRequest, bounds: RequestBounds): Promise<Answer>;
  /** Every form of a credential of the connection, the tokens of its logins among them. */
  secretForms(): readonly string[];
  /** Ends the login, where the package made one, and then every socket. */
  close(): Promise<void>;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take. Select fewer rows or columns.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, the most this package reads.`;
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const NO_TIME = "No time was left to send the request.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password or token goes nowhere else. Enter the final address as Host and Port.";

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string): unknown {
  const refused = refusesParse(text);
  if (refused !== null) {
    throw new DremioError("byte-budget-refusal", refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP, { unsettled: true });
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, timeoutMs: number, forms: readonly string[]): DremioError {
  const reason = asSentence(quoted(failure.message, forms));
  const unsettled = !failure.neverSent;
  switch (failure.failureKind) {
    case "timeout":
      return new DremioError("timeout", `Dremio did not answer within ${seconds(timeoutMs)}.`, {
        unsettled: true,
        passing: true,
      });
    case "aborted":
      return new DremioError("cancelled", CANCELLED, { unsettled: true });
    case "too-large":
      return new DremioError("byte-budget-refusal", TOO_LARGE, { unsettled: true });
    case "redirect":
      return new DremioError("connection", REDIRECTED, { unsettled: true });
    case "tls":
      return new DremioError(
        "connection",
        `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        { unsettled },
      );
    default:
      return new DremioError("connection", `${reason} Check Host, Port and the network path.`, {
        unsettled,
        passing: true,
      });
  }
}

/** Whether a read that failed with `error` may be answered when it is sent again at once. */
function mayRepeat(error: unknown, operation: OperationName): boolean {
  if (OPERATIONS[operation].method !== "GET" || !isPassing(error)) return false;
  const { status } = error.facts;
  return status === undefined ? error.kind === "connection" : status === 429 || status === 502 || status === 503;
}

export interface ClientInput {
  readonly options: ConnectionOptions;
  readonly egress: SocketEgress;
  readonly times?: Times;
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient({ options, egress, times = TIMES }: ClientInput): Client {
  const { origin, authority, tls, signIn } = options;
  const transportOf = (maxSockets: number, more: { signer?: RequestSigner; authorization?: string } = {}) =>
    createTextTransport({
      origin,
      authority,
      tls,
      maxSockets,
      headers: {
        accept: "application/json",
        "user-agent": "LibreDB-Studio",
        ...(more.authorization === undefined ? {} : { authorization: more.authorization }),
      },
      ...(more.signer === undefined ? {} : { signer: more.signer }),
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });

  /** The token the requests of the session carry, each read as the request is written. */
  let bearer = "";
  const signer: RequestSigner = {
    headerNames: ["authorization"],
    sign: () => ({ authorization: `Bearer ${bearer}` }),
  };
  const statements = transportOf(MAX_STATEMENTS, { signer });
  const others = transportOf(MAX_OTHERS, { signer });
  const stops = transportOf(MAX_STOPS, { signer });
  const logins = transportOf(1);
  let closed = false;

  const tokens = createTokens({
    signIn,
    logoutMs: times.logoutMs,
    async login(body) {
      try {
        const { status, text } = await logins.request({
          method: "POST",
          url: endpointUrl(origin, pathOf("login", []), configError),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(times.requestMs),
          maxResponseBytes: 1_048_576,
        });
        if (status === 200) return parsed(text);
        throw refusalOf(status, parsed(text), {
          operation: "login",
          typedToken: false,
          secretForms: options.secretForms,
        });
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, times.requestMs, options.secretForms) : error;
      }
    },
    async logout(token) {
      // This route ends the login that is named with `_dremio`, not one named with `Bearer`.
      const ending = transportOf(1, { authorization: `_dremio${token}` });
      try {
        await ending.request({
          method: "DELETE",
          url: endpointUrl(origin, pathOf("logout", []), configError),
          signal: AbortSignal.timeout(times.logoutMs),
          maxResponseBytes: 65_536,
        });
      } finally {
        ending.close();
      }
    },
  });
  const secretForms = (): readonly string[] => [...options.secretForms, ...tokens.forms()];

  const once = async (request: DremioRequest, bounds: RequestBounds, renews: boolean): Promise<Answer> => {
    const { operation, parts = [], query, body } = request;
    const { signal, untilSent, deadline } = bounds;
    if (closed) throw new DremioError("connection", CLOSED);
    if (signal.aborted || untilSent?.aborted === true) throw new DremioError("cancelled", CANCELLED);
    const timeoutMs = Math.min(
      operation === "start" ? Number.POSITIVE_INFINITY : times.requestMs,
      deadline - Date.now(),
    );
    if (timeoutMs <= 0) throw new DremioError("timeout", NO_TIME);
    const url = endpointUrl(origin, pathOf(operation, parts), configError, new URLSearchParams(query));
    const timed = AbortSignal.any([signal, AbortSignal.timeout(Math.min(Math.ceil(timeoutMs), 2_147_483_647))]);
    let token: string;
    try {
      token = await tokens.get(untilSent === undefined ? timed : AbortSignal.any([timed, untilSent]));
    } catch (error) {
      if (!(error instanceof DremioError)) throw error;
      // The request did not go out, so nothing came of it, whatever became of the login.
      const isStopped = signal.aborted || (untilSent !== undefined && untilSent.aborted);
      if (error.kind === "cancelled" && !isStopped) {
        throw new DremioError("timeout", `Dremio did not answer the sign-in within ${seconds(timeoutMs)}.`);
      }
      const { unsettled: _login, ...facts } = error.facts;
      throw new DremioError(error.kind, error.message, facts);
    }
    bearer = token;
    const transport = OF_A_STATEMENT.has(operation) ? statements : operation === "cancel" ? stops : others;
    try {
      const { status, text } = await transport.request({
        method: OPERATIONS[operation].method,
        url,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: timed,
        ...(untilSent === undefined ? {} : { signalUntilSent: untilSent }),
        maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
      });
      if (status === 200 || status === 204) {
        const bytes = Buffer.byteLength(text, "utf8");
        if (operation === "results" || operation === "cancel") return { body: {}, text, bytes };
        const answered = parsed(text);
        if (!isObject(answered)) throw notDremio();
        return { body: answered, text: "", bytes };
      }
      const typedToken = signIn.kind === "token";
      throw refusalOf(status, parsed(text), { operation, typedToken, secretForms: secretForms() });
    } catch (error) {
      if (error instanceof DremioError && error.facts.status === 401) {
        const renewable = tokens.refused(token);
        if (renewable && renews) return once(request, bounds, false);
      }
      if (!(error instanceof TransportFailure)) throw error;
      // The signal that ends a request only while it waits is what ended this one, so nothing of it left.
      if (error.failureKind === "aborted" && !signal.aborted) throw new DremioError("cancelled", CANCELLED);
      throw worded(error, timeoutMs, secretForms());
    }
  };

  return {
    async send(request, bounds) {
      for (const pauseMs of times.repeatPausesMs) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- a read is sent again after a pause, one at a time.
          return await once(request, bounds, true);
        } catch (error) {
          if (!mayRepeat(error, request.operation) || Date.now() + pauseMs >= bounds.deadline) throw error;
          // What ended meanwhile is read by the next attempt, before a byte of it is written.
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await pause(pauseMs, bounds.signal);
        }
      }
      return once(request, bounds, true);
    },
    secretForms,
    async close() {
      if (closed) return;
      closed = true;
      await tokens.close();
      for (const transport of [statements, others, stops, logins]) transport.close();
    },
  };
}
