/**
 * The only module that sends a request. It takes a request of the closed table (operations.ts) and sends it to the
 * org's own My Domain over the SDK's text transport: never a redirect followed, never an address of an answer called,
 * and with a token that only this module and sign-in.ts hold.
 *
 * Nothing is sent again by itself but one request: where Salesforce says that the session of a token is over, a new
 * token is asked for and the same request, which reads, goes out once more. A request that failed otherwise may have
 * been counted among the org's calls, so another try is for the user to decide.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { requireReadable } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, SalesforceError } from "./errors";
import { type ApiRequest, type OperationName, requestOf, TOKEN_REQUEST } from "./operations";
import { isSessionOver, notSalesforce, refusalOf, tokenRefusalOf } from "./refusals";
import { serverText } from "./server-text";
import { createSessions, TOKEN_TIMEOUT_MS } from "./sign-in";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { type Usage, usageOf } from "./usage";

const MIB = 1_048_576;
/** An org of a Developer Edition refuses more than five requests of twenty seconds at once. */
const MAX_SOCKETS = 4;
const MAX_ERROR_BYTES = MIB;

/** The most an answer may take, in MiB, and the most a request, in seconds. A query ends by itself after 120. */
const BOUNDS: Readonly<Record<OperationName | "token", { readonly mib: number; readonly seconds: number }>> = {
  token: { mib: 0.0625, seconds: TOKEN_TIMEOUT_MS / 1_000 },
  versions: { mib: 0.25, seconds: 30 },
  root: { mib: 0.25, seconds: 30 },
  objects: { mib: 32, seconds: 60 },
  describe: { mib: 8, seconds: 60 },
  describeMany: { mib: 64, seconds: 60 },
  query: { mib: 32, seconds: 130 },
  more: { mib: 32, seconds: 130 },
};

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** When the call it is for must have ended, in epoch milliseconds. */
  readonly deadline: number;
  /** The statement the request is for, to be taken out of an error's words. */
  readonly statement?: string;
}

export interface Answer {
  readonly text: string;
  /** The length of the text in UTF-8. */
  readonly bytes: number;
  /** When what was answered last changed, or the time of the answer, as HTTP writes a date. */
  readonly lastModified: string | null;
  readonly date: string | null;
  /** What this answer said of the org's calls. */
  readonly usage: Usage | undefined;
}

/** An answer whose text is taken a part at a time. */
export interface AnswerInParts {
  /** The next bytes, or null after the last. */
  read(): Promise<Buffer | null>;
  close(): void;
  readonly usage: Usage | undefined;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ApiRequest) => Promise<Answer>;

export interface Client {
  /** Asks for the token, so that a wrong credential is refused before anything else is asked for. */
  signIn(bounds: RequestBounds): Promise<void>;
  send(request: ApiRequest, bounds: RequestBounds): Promise<Answer>;
  sendInParts(request: ApiRequest, bounds: RequestBounds): Promise<AnswerInParts>;
  /** What the last answer that said so stated of the org's calls. */
  usage(): Usage | undefined;
  /** How many calls of the API this client sent. */
  calls(): number;
  close(): void;
}

export interface ClientInput {
  readonly options: ConnectionOptions;
  readonly egress: SocketEgress;
}

const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const NOT_TOLD =
  "Stopped. Salesforce was not told, as it has no way to: the query may run on there until it ends or times out, and its API call is counted once it arrived.";
const NOT_SENT = "Stopped before anything was sent.";
export const REDIRECTED =
  "The address answered with a redirect, which is not followed. The My Domain may have been renamed: copy it again from Setup, My Domain.";
/** What to look at where a connection could not be made or broke off. */
export const CHECK_PATH = "Check My Domain and the network path.";
const NO_TIME = "No time was left to send the request.";
/** The SDK refuses every 3xx in one form of words. This one says that nothing changed, and leads nowhere. */
const UNCHANGED = /^The server answered HTTP 304\b/;

/** Thrown for an answer to `objects` that says that nothing changed since the date it was asked with. */
export class Unchanged extends Error {}

/** The JSON of an answer, or undefined for a text that is none. */
export function jsonOf(text: string): unknown {
  requireReadable(text);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The object of an answer, which every success of the API but the list of versions is. */
export function objectIn(text: string): Readonly<Record<string, unknown>> {
  const answer = jsonOf(text);
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw notSalesforce();
  return answer as Readonly<Record<string, unknown>>;
}

/** The JSON of an error, or undefined for one that is none or is too long to be one. */
async function errorIn(answer: { rest(maxBytes: number): Promise<string> }): Promise<unknown> {
  try {
    return jsonOf(await answer.rest(MAX_ERROR_BYTES));
  } catch (error) {
    if (error instanceof TransportFailure && error.failureKind === "too-large") return undefined;
    throw error;
  }
}

const isQuery = (operation: OperationName | "token"): boolean => operation === "query" || operation === "more";

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  { operation, timeoutMs, mib }: { operation: OperationName | "token"; timeoutMs: number; mib: number },
  forms: readonly string[],
): SalesforceError {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return new SalesforceError(
        "timeout",
        `Salesforce did not answer within ${Math.max(1, Math.round(timeoutMs / 1_000))} seconds.`,
      );
    case "aborted":
      if (!isQuery(operation)) return new SalesforceError("cancelled", CANCELLED);
      return new SalesforceError("cancelled", failure.neverSent ? NOT_SENT : NOT_TOLD);
    case "too-large":
      return new SalesforceError(
        "byte-budget-refusal",
        `The answer is larger than ${mib} MiB, the most one request may take. Select fewer fields.`,
      );
    case "redirect":
      return new SalesforceError("connection", REDIRECTED);
    case "tls":
      return new SalesforceError(
        "connection",
        `${reason}. The certificate must name the My Domain and be signed by an authority this machine trusts.`,
      );
    default:
      return new SalesforceError("connection", `${reason}. ${CHECK_PATH}`);
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient({ options, egress }: ClientInput): Client {
  const { origin, tls, consumerKey, consumerSecret } = options;
  const transportOf = (maxSockets: number, authorization?: string) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: {
        accept: "application/json",
        "user-agent": "LibreDB-Studio",
        ...(authorization === undefined ? {} : { authorization }),
      },
      requestHeaderNames: ["sforce-query-options", "if-modified-since"],
      responseHeaderNames: ["sforce-limit-info", "last-modified", "date"],
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const basic = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`, "utf8").toString("base64")}`;
  const tokenTransport = transportOf(1, basic);
  /** What carries no credential at all. */
  const bare = transportOf(1);
  let closed = false;
  let usage: Usage | undefined;
  let calls = 0;
  const secretForms = (): readonly string[] => [...options.secretForms, ...sessions.secretForms()];

  const askForToken = async (signal: AbortSignal) => {
    try {
      const { status, text } = await tokenTransport.request({
        method: TOKEN_REQUEST.method,
        url: endpointUrl(origin, TOKEN_REQUEST.path, configError),
        form: TOKEN_REQUEST.form,
        signal,
        maxResponseBytes: BOUNDS.token.mib * MIB,
      });
      if (status !== 200) throw tokenRefusalOf(status, jsonOf(text));
      return objectIn(text);
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      const said = { operation: "token", timeoutMs: TOKEN_TIMEOUT_MS, mib: BOUNDS.token.mib } as const;
      throw worded(error, said, options.secretForms);
    }
  };
  const sessions = createSessions({ ask: askForToken, transportOf: (bearer) => transportOf(MAX_SOCKETS, bearer) });

  /** One request and its answer's head, or the failure the answer is. */
  const exchange = async (request: ApiRequest, bounds: RequestBounds, timed: AbortSignal, again: boolean) => {
    const { operation } = request;
    const { method, path, query, body, headers } = requestOf(request);
    const session = operation === "versions" ? undefined : await sessions.get(timed);
    const url = endpointUrl(origin, path, configError);
    const counts = session !== undefined;
    if (counts) calls += 1;
    const answer = await (session?.transport ?? bare)
      .requestInParts({
        method,
        url: query === undefined ? url : `${url}?${query}`,
        ...(body === undefined ? {} : { body }),
        headers,
        signal: timed,
      })
      .catch((error: unknown) => {
        if (counts && error instanceof TransportFailure && error.neverSent) calls -= 1;
        throw error;
      });
    usage = usageOf(answer.headers["sforce-limit-info"]) ?? usage;
    if (answer.status === 200) return answer;
    const said = await errorIn(answer);
    if (session !== undefined && again && isSessionOver(answer.status, said)) {
      sessions.drop(session);
      return exchange(request, bounds, timed, false);
    }
    const { statement } = bounds;
    throw refusalOf(answer.status, said, { operation, statement, secretForms: secretForms() });
  };

  /** Does `work` with the time an operation has, and words a failure of the transport. */
  const within = async <T>(
    operation: OperationName | "token",
    bounds: RequestBounds,
    work: (timed: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const { seconds, mib } = BOUNDS[operation];
    if (closed) throw new SalesforceError("connection", CLOSED);
    if (bounds.signal.aborted) {
      throw new SalesforceError("cancelled", isQuery(operation) ? NOT_SENT : CANCELLED);
    }
    const timeoutMs = Math.min(seconds * 1_000, bounds.deadline - Date.now());
    if (timeoutMs <= 0) throw new SalesforceError("timeout", NO_TIME);
    try {
      return await work(AbortSignal.any([bounds.signal, AbortSignal.timeout(timeoutMs)]));
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      if (operation === "objects" && error.failureKind === "redirect" && UNCHANGED.test(error.message)) {
        throw new Unchanged();
      }
      throw worded(error, { operation, timeoutMs, mib }, secretForms());
    }
  };

  return {
    signIn: (bounds) =>
      within("token", bounds, async (timed) => {
        await sessions.get(timed);
      }),
    send: (request, bounds) =>
      within(request.operation, bounds, async (timed) => {
        const answer = await exchange(request, bounds, timed, true);
        const text = await answer.rest(BOUNDS[request.operation].mib * MIB);
        const { "last-modified": lastModified, date, "sforce-limit-info": limit } = answer.headers;
        return { text, bytes: Buffer.byteLength(text, "utf8"), lastModified, date, usage: usageOf(limit) };
      }),
    sendInParts: (request, bounds) =>
      within(request.operation, bounds, async (timed) => {
        const answer = await exchange(request, bounds, timed, true);
        return {
          read: () => within(request.operation, bounds, () => answer.read()),
          close: () => answer.close(),
          usage: usageOf(answer.headers["sforce-limit-info"]),
        };
      }),
    usage: () => usage,
    calls: () => calls,
    close() {
      closed = true;
      sessions.close();
      tokenTransport.close();
      bare.close();
    },
  };
}
