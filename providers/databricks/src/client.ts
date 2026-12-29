/**
 * The only module that sends a request. It takes an operation of the closed table by name (operations.ts) and sends it
 * to the workspace's own host over the SDK's text transport: never a redirect followed, never an address of an answer
 * used, and with a token that only this module and sign-in.ts hold.
 *
 * What is sent again: a request Databricks refused with 429, since it did nothing, and a read or a stop it was not
 * available for. A start that got another answer, or none, may have started a statement that is billed, and there is no
 * key that would make a second one the same statement, so it is never sent twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, type RequestSigner } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, DatabricksError } from "./errors";
import { OF_A_STATEMENT, type OperationName, OPERATIONS, pathOf } from "./operations";
import { isTokenRefused, notDatabricks, refusalOf, THROTTLED_CODE, tokenRefusalOf, UNAVAILABLE_CODE } from "./refusals";
import { serverText } from "./server-text";
import { beforeSending, createTokens, type TokenSource } from "./sign-in";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { pause } from "./wait";

/** The most statements of a connection that run at once. */
export const MAX_STATEMENTS = 4;
/** Requests of every other kind open at once; a further one waits inside its own time bound. */
const MAX_OTHERS = 4;
const MAX_ANSWER_MIB = 32;
/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;
/** The pauses before a refused request is sent again where the server names none; after the last one it fails. */
const REPEAT_PAUSES_MS: readonly number[] = Object.freeze([250, 500, 1_000]);
/** The longest pause of the server's that is waited for. */
const MAX_RETRY_AFTER_S = 10;
const TOKEN_PATH = "/oidc/v1/token";

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** Ends it as `signal` does, but only until the request can be written: one that may be on its way is not ended by it. */
  readonly untilSent?: AbortSignal;
  /** When the call it is for must have ended, in epoch milliseconds. */
  readonly deadline: number;
}

export type JsonObject = Readonly<Record<string, unknown>>;

export interface DatabricksRequest {
  readonly operation: OperationName;
  /** What fills the places of the operation's path. */
  readonly parts?: readonly string[];
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: JsonObject;
  /** Sends it with the token statements start with, where that is another one: a start, and a stop that needs it. */
  readonly asStarter?: boolean;
}

export interface Answer {
  readonly body: JsonObject;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: DatabricksRequest) => Promise<Answer>;

export interface Client {
  send(request: DatabricksRequest, bounds: RequestBounds): Promise<Answer>;
  /** Every form of a credential of the connection, the tokens it was given since among them. */
  secretForms(): readonly string[];
  close(): void;
}

export interface ClientInput {
  readonly options: ConnectionOptions;
  /** Whether statements start with a token for reads alone, where the package asks for its tokens itself. */
  readonly readOnly: boolean;
  readonly egress: SocketEgress;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take. Select fewer rows or columns.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take. Select fewer rows or columns.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of Databricks' does.`;
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const REDIRECTED = "The address answered with a redirect, which is not followed, so the token goes nowhere else.";
const NO_TIME = "No time was left to send the request.";

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string): unknown {
  const refused = refusesParse(text);
  if (refused !== null) {
    const sentence = refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP;
    throw new DatabricksError("byte-budget-refusal", sentence, { unsettled: true });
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
function worded(failure: TransportFailure, timeoutMs: number, forms: readonly string[]): DatabricksError {
  const reason = serverText(failure.message, forms);
  const unsettled = !failure.neverSent;
  switch (failure.failureKind) {
    case "timeout":
      return new DatabricksError("timeout", `Databricks did not answer within ${seconds(timeoutMs)}.`, {
        unsettled: true,
        passing: true,
      });
    case "aborted":
      return new DatabricksError("cancelled", CANCELLED, { unsettled: true });
    case "too-large":
      return new DatabricksError("byte-budget-refusal", TOO_LARGE, { unsettled: true });
    case "redirect":
      return new DatabricksError("connection", REDIRECTED);
    case "tls":
      return new DatabricksError(
        "connection",
        `${reason}. The certificate must name the host and be signed by an authority this machine trusts.`,
        { unsettled },
      );
    default:
      return new DatabricksError("connection", `${reason}. Check Server hostname and the network path.`, {
        unsettled,
        passing: true,
      });
  }
}

/** The pause the server asks for; one that is not waited for has no end, so the request is not sent again. */
function askedPause(retryAfter: string | null): { readonly retryAfterMs?: number } {
  if (retryAfter === null || !/^\d{1,9}$/.test(retryAfter)) return {};
  const wait = Number(retryAfter);
  return { retryAfterMs: wait > MAX_RETRY_AFTER_S ? Number.POSITIVE_INFINITY : wait * 1_000 };
}

function withPause(error: DatabricksError, retryAfter: string | null): DatabricksError {
  return new DatabricksError(error.kind, error.message, { ...error.facts, ...askedPause(retryAfter) });
}

/** The answer's object, which every success of the API is; the one of a stop may be empty. */
function objectOf(text: string, mayBeEmpty: boolean): JsonObject {
  if (mayBeEmpty && text.trim() === "") return {};
  const answer = parsed(text);
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw notDatabricks();
  return answer as JsonObject;
}

/** Whether a request that failed with `error` did nothing, or changes nothing by being done twice. */
function mayRepeat(error: unknown, operation: OperationName | "token"): error is DatabricksError {
  if (!(error instanceof DatabricksError)) return false;
  return error.facts.code === THROTTLED_CODE || (operation !== "start" && error.facts.code === UNAVAILABLE_CODE);
}

/** `once`, and again after a pause while it fails with what `mayRepeat` allows. */
async function repeating<T>(
  operation: OperationName | "token",
  { signal, untilSent, deadline }: RequestBounds,
  once: () => Promise<T>,
): Promise<T> {
  for (const pauseMs of REPEAT_PAUSES_MS) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- a refused request is sent again after a pause, one at a time.
      return await once();
    } catch (error) {
      if (!mayRepeat(error, operation)) throw error;
      const wait = error.facts.retryAfterMs ?? pauseMs;
      if (Date.now() + wait >= deadline) throw error;
      // What ended meanwhile is read by the next attempt, before a byte of it is written.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(wait, ...(untilSent === undefined ? [signal] : [signal, untilSent]));
    }
  }
  return once();
}

/** A signer that hands out the token its transport's requests were last given. */
function bearer(): { readonly signer: RequestSigner; hold(token: string): void } {
  let held = "";
  return {
    signer: { headerNames: ["authorization"], sign: () => ({ authorization: `Bearer ${held}` }) },
    hold(token) {
      held = token;
    },
  };
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient({ options, readOnly, egress }: ClientInput): Client {
  const { origin, tls, workspaceId, signIn } = options;
  const headers = {
    accept: "application/json",
    "user-agent": "LibreDB-Studio",
    ...(workspaceId === undefined ? {} : { "x-databricks-org-id": workspaceId }),
  };
  const transportOf = (maxSockets: number, more: { signer?: RequestSigner; authorization?: string }) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: { ...headers, ...(more.authorization === undefined ? {} : { authorization: more.authorization }) },
      ...(more.signer === undefined ? {} : { signer: more.signer }),
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  /** A transport and the token its requests carry: a transport for each kind, so no token reaches another's request. */
  const lane = (maxSockets: number, source: TokenSource) => {
    const { signer, hold } = bearer();
    return { transport: transportOf(maxSockets, { signer }), hold, source };
  };
  const secretForms = (): readonly string[] => [...options.secretForms, ...tokens.forms()];
  let closed = false;

  const basic =
    signIn.kind === "oauth" ? `Basic ${Buffer.from(`${signIn.id}:${signIn.secret}`, "utf8").toString("base64")}` : "";
  const tokenTransport = signIn.kind === "oauth" ? transportOf(1, { authorization: basic }) : undefined;
  const inWorkspace = workspaceId === undefined ? undefined : new URLSearchParams({ o: workspaceId });
  const tokens = createTokens({
    signIn,
    readOnly,
    ask: (scope, signal) => {
      const bounds = { signal, deadline: Date.now() + REQUEST_TIMEOUT_MS };
      return repeating("token", bounds, async () => {
        if (tokenTransport === undefined) throw new Error("A typed token is never asked for.");
        try {
          const { status, text, retryAfter } = await tokenTransport.request({
            method: "POST",
            url: endpointUrl(origin, TOKEN_PATH, configError, inWorkspace),
            form: { grant_type: "client_credentials", scope },
            signal,
            maxResponseBytes: 1_048_576,
          });
          if (status !== 200) {
            throw withPause(tokenRefusalOf(status, parsed(text), scope, options.secretForms), retryAfter);
          }
          return objectOf(text, false);
        } catch (error) {
          if (!(error instanceof TransportFailure)) throw error;
          throw worded(error, REQUEST_TIMEOUT_MS, options.secretForms);
        }
      });
    },
  });
  const starts = lane(MAX_STATEMENTS, tokens.statement);
  const statements = lane(MAX_STATEMENTS, tokens.ordinary);
  const others = lane(MAX_OTHERS, tokens.ordinary);

  const once = async (request: DatabricksRequest, bounds: RequestBounds, again: boolean): Promise<Answer> => {
    const { operation, parts = [], query, body, asStarter = operation === "start" } = request;
    const { signal, untilSent, deadline } = bounds;
    if (closed) throw new DatabricksError("connection", CLOSED);
    if (signal.aborted || untilSent?.aborted === true) throw new DatabricksError("cancelled", CANCELLED);
    const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now());
    if (timeoutMs <= 0) throw new DatabricksError("timeout", NO_TIME);
    const { transport, hold, source } = asStarter ? starts : OF_A_STATEMENT.has(operation) ? statements : others;
    const timed = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let token: string;
    try {
      token = await source.get(untilSent === undefined ? timed : AbortSignal.any([timed, untilSent]));
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw beforeSending(error);
      throw beforeSending(worded(error, timeoutMs, secretForms()));
    }
    hold(token);
    const { method } = OPERATIONS[operation];
    try {
      const { status, text, retryAfter } = await transport.request({
        method,
        url: endpointUrl(origin, pathOf(operation, parts), configError, new URLSearchParams(query)),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: timed,
        ...(untilSent === undefined ? {} : { signalUntilSent: untilSent }),
        maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
      });
      if (status === 200) {
        return { body: objectOf(text, operation === "cancel"), bytes: Buffer.byteLength(text, "utf8") };
      }
      throw withPause(refusalOf(status, parsed(text), { operation, secretForms: secretForms() }), retryAfter);
    } catch (error) {
      if (isTokenRefused(error)) {
        // A token that was asked for may have been revoked before its time, so all but a start is sent once more.
        const renewable = source.refused(token);
        if (renewable && again && operation !== "start") return once(request, bounds, false);
        throw error;
      }
      if (!(error instanceof TransportFailure)) throw error;
      // The signal that ends a request only while it waits is what ended this one, so nothing of it left.
      if (error.failureKind === "aborted" && !signal.aborted) throw new DatabricksError("cancelled", CANCELLED);
      throw worded(error, timeoutMs, secretForms());
    }
  };

  return {
    send: (request, bounds) => repeating(request.operation, bounds, () => once(request, bounds, true)),
    secretForms,
    close() {
      closed = true;
      tokens.close();
      for (const { transport } of [starts, statements, others]) transport.close();
      tokenTransport?.close();
    },
  };
}
