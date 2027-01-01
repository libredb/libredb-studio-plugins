/**
 * Firestore REST v1 over the SDK's text transport, the only module that puts a Firestore request on the wire.
 *
 * Every request passes buildRequest, the closed table of spec S1, before a token is asked for or a socket opened.
 * The bearer token is a connection header of the text transport, so each token gets its own API lane; a lane a newer
 * token replaced closes once its in-flight requests finish. Every API lane carries both routing headers and, for an
 * authorized-user credential with a quota project, x-goog-user-project. Every lane dials through the call's socket
 * egress service (`ctx.socketEgress`) but the metadata lane: a client built without it is refused by name before
 * anything else, the API lanes take the lookup the service answered for the origin's host when the client was built, so
 * a literal address the service refuses is refused then, before any lane, and the token lane asks the service for its
 * own host. The service refuses link-local and metadata addresses for every lane it serves, and its refusal is the
 * answer (plan D3). The metadata lane dials through the open's metadata egress service (`ctx.metadataEgress`), which
 * Studio hands only to an operator-seeded connection whose operator opted in and which answers only the declared
 * metadata host; where the open holds none, the metadata step is refused by name. A non-2xx answer is read as Google's error envelope and mapped by
 * errors.ts; a 2xx body that is not JSON is an explicit error.
 * Against the emulator, one plain-HTTP lane whose only authorization header is the literal `Bearer owner` serves every
 * request, and no token source, token request or metadata request is ever built.
 * An answer that holds documents is read from its connection as they are asked for (`open`, answer-list.ts); every other
 * one is read whole, up to a size and a number of values (`send`).
 * Every request runs under one signal: the caller's cancel, the client's close and a deadline of the connection's query
 * timeout plus LIMITS.deadlineGraceMs; close() aborts what is in flight, closes every lane and the token source, and
 * refuses every later send. Of an answer that is read as it is asked for, only the time spent waiting for Firestore counts.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  type TextResponse,
  type TextTransportWithParts,
} from "@libredb/provider-sdk/net";
import { ANSWER_SENTENCES, type AnswerElements, AnswerList, parsedAnswer } from "./answer-list";
import { DEFAULT_DATABASE_ID, FIRESTORE_API_ORIGIN, FIRESTORE_SCOPE, LIMITS } from "./constants";
import type { FirestoreAuth } from "./credential-policy";
import { requireEgress } from "./egress";
import {
  type ErrorContext,
  endsInError,
  type GoogleError,
  googleErrorIn,
  mapGoogleError,
  mapTransportFailure,
  readGoogleError,
} from "./errors";
import { quotaProjectHeaders } from "./google/credentials";
import { createGoogleTokenSource } from "./google/token-source";
import { FirestoreFailure } from "./kinds";
import { databaseName, type FirestoreTarget } from "./names";
import { buildRequest, type FirestoreRequest } from "./requests";
import type { FirestoreSeams } from "./seams";
import { secretForms } from "./server-text";
import { FIRESTORE_FAILURES, FirestoreTransportFailure } from "./transport-failures";

export interface SendOptions {
  readonly signal: AbortSignal;
  readonly context: ErrorContext;
}

export interface FirestoreClientOptions {
  /** The connection's query timeout; DEFAULT_QUERY_TIMEOUT_MS when absent. */
  readonly queryTimeoutMs?: number;
  /**
   * The call's socket egress service (`ctx.socketEgress`), which every lane but the metadata server's dials through;
   * absent, nothing is dialled.
   */
  readonly egress: SocketEgress | undefined;
  /**
   * The open's metadata egress service (`ctx.metadataEgress`), which the metadata server's lane dials through; absent
   * where the open holds none, and the metadata step is then refused by name.
   */
  readonly metadataEgress?: SocketEgress | undefined;
}

/** The requests whose answer holds documents in a list. */
export type DocumentsRequest = Extract<FirestoreRequest, { kind: "runQuery" | "batchGet" | "listDocuments" }>;

/** An answer whose documents are read as they are asked for (`AnswerList`). Whoever opened it closes it. */
export interface FirestoreAnswer {
  /** The elements that follow, one for each document and some with none; every read after a failure fails with it too. */
  read(): Promise<AnswerElements>;
  /** Once it is done: what a listing says beside its documents, or an answer of another form than its request's. */
  readonly rest: unknown;
  /** The bytes that were read so far, without the indentation. */
  readonly bytes: number;
  close(): void;
}

export interface FirestoreClient {
  readonly mode: "google" | "emulator";
  readonly target: FirestoreTarget;
  /** The parsed JSON of a 2xx answer; a mapped error otherwise. */
  send(request: FirestoreRequest, options: SendOptions): Promise<unknown>;
  /**
   * The documents of a 2xx answer, read from it as they are asked for; a mapped error otherwise, from here or from the
   * read that meets it. The request has a connection of its own until its answer was read or closed.
   */
  open(request: DocumentsRequest, options: SendOptions): Promise<FirestoreAnswer>;
  close(): void;
}

export const FIRESTORE_TRANSPORT_SENTENCES = Object.freeze({
  notJson: ANSWER_SENTENCES.notJson,
  closed: "The Firestore connection is closed",
});

const S = FIRESTORE_TRANSPORT_SENTENCES;
const API_MAX_SOCKETS = 8;
/**
 * The sockets of the answers that are read as they are asked for, apart from the others'. One that waits for its reader
 * keeps its own, so this is no line to stand in: were it as short, a few results that wait would hold up the one they
 * wait for. Studio lets each wait for a minute at the most.
 */
const DOCUMENTS_MAX_SOCKETS = 1_000;
const EMULATOR_BEARER = "owner";
/** Studio's default query timeout, in milliseconds, for a connection that states none. */
export const DEFAULT_QUERY_TIMEOUT_MS = 60_000;

interface Lane {
  readonly bearer: string;
  readonly node: TextTransportWithParts;
  /** The transport of the answers that are read as they are asked for, built with the first of them. */
  readonly documents: () => TextTransportWithParts;
  /** The requests under way, and the answers whose connection is still read. */
  inFlight: number;
  close(): void;
}

/** The web SDK's REST routing headers: the project, the database when it is not the default, and the resource prefix. */
export function routingHeaders(target: FirestoreTarget): Readonly<Record<string, string>> {
  const params =
    target.databaseId === DEFAULT_DATABASE_ID
      ? `project_id=${target.projectId}`
      : `project_id=${target.projectId}&database_id=${target.databaseId}`;
  return { "x-goog-request-params": params, "google-cloud-resource-prefix": databaseName(target) };
}

function httpsOrigin(url: string): HttpOrigin {
  return httpOrigin("https", new URL(url).hostname, 443, FIRESTORE_FAILURES.refusal);
}

function tlsFor(origin: HttpOrigin) {
  return origin.scheme === "https" ? { rejectUnauthorized: true, identity: origin.host } : null;
}

/** An answer that holds Google's error envelope, as its text or parsed. */
type Refused = Pick<TextResponse, "status" | "retryAfter"> & ({ readonly text: string } | { readonly parsed: unknown });

/**
 * Google's error envelope plus the Retry-After header as received; errors.ts chooses between RetryInfo's delay and
 * the header and writes the 429 sentence, so this module normalises neither.
 */
function answerError(response: Refused): GoogleError {
  const error =
    "text" in response
      ? readGoogleError(response.status, response.text)
      : googleErrorIn(response.status, response.parsed);
  return response.retryAfter === null ? error : { ...error, retryAfter: response.retryAfter };
}

/**
 * The package's own refusal raised on the way (the closed table, a token refusal, a URL refusal) passes; the rest is
 * mapped, the transport's failure by its kind.
 */
function failure(error: unknown, context: ErrorContext): unknown {
  return error instanceof FirestoreFailure && !(error instanceof FirestoreTransportFailure)
    ? error
    : mapTransportFailure(error, context);
}

/** The failure of a request `signal` ended, as the transport words it: at its deadline, or for any other reason. */
function stoppedBy(signal: AbortSignal): FirestoreTransportFailure {
  const reason: unknown = signal.reason;
  const late = reason instanceof DOMException && reason.name === "TimeoutError";
  return new FirestoreTransportFailure(late ? "timeout" : "aborted", "The answer was ended before it was read");
}

export function createFirestoreClient(
  target: FirestoreTarget,
  auth: FirestoreAuth,
  seams: FirestoreSeams,
  options: FirestoreClientOptions,
): FirestoreClient {
  const egress = requireEgress(options.egress);
  const deadlineMs = Math.min(
    (options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS) + LIMITS.deadlineGraceMs,
    LIMITS.maxTimerMs,
  );
  const closer = new AbortController();
  const origin =
    auth.mode === "emulator"
      ? httpOrigin("http", auth.emulator.host, auth.emulator.port, FIRESTORE_FAILURES.refusal)
      : httpsOrigin(FIRESTORE_API_ORIGIN);
  // Asked once, here: a literal address the service refuses is refused before any lane or token request.
  const apiLookup = egress.lookup(origin.host);
  const { metadataEgress } = options;
  const tokens =
    auth.mode === "emulator"
      ? null
      : createGoogleTokenSource(auth.credentials, {
          scope: FIRESTORE_SCOPE,
          maxResponseBytes: LIMITS.tokenResponseBytes,
          now: () => seams.now(),
          timeoutSignal: (ms) => seams.timeoutSignal(ms),
          createTransport: seams.createTransport,
          lookup: (host) => egress.lookup(host),
          metadataLookup: metadataEgress === undefined ? null : (host) => metadataEgress.lookup(host),
          failures: FIRESTORE_FAILURES,
        });
  // The emulator lane carries Bearer owner alone: no routing header and no quota project, since no credential exists.
  const extraHeaders: Readonly<Record<string, string>> =
    auth.mode === "emulator" ? {} : { ...routingHeaders(target), ...quotaProjectHeaders(auth.credentials) };
  const lanes = new Set<Lane>();
  let current: Lane | null = null;

  // Only a lane this client still owns closes here: close() already closed and dropped every lane it held.
  const retire = (lane: Lane) => {
    if (!lanes.has(lane) || lane === current || lane.inFlight !== 0) return;
    lane.close();
    lanes.delete(lane);
  };

  function createLane(bearer: string): Lane {
    const transport = (maxSockets: number) =>
      seams.createTransport(
        {
          origin,
          tls: tlsFor(origin),
          maxSockets,
          headers: { authorization: `Bearer ${bearer}`, ...extraHeaders },
          lookup: () => apiLookup,
          failures: FIRESTORE_FAILURES,
          refusesUpgrade: true,
        },
        tokens === null ? "emulator" : "api",
      );
    const node = transport(API_MAX_SOCKETS);
    let documents: TextTransportWithParts | undefined;
    return {
      bearer,
      node,
      documents: () => (documents ??= transport(DOCUMENTS_MAX_SOCKETS)),
      inFlight: 0,
      close() {
        node.close();
        documents?.close();
      },
    };
  }

  async function laneFor(signal: AbortSignal): Promise<Lane> {
    const bearer = tokens === null ? EMULATOR_BEARER : await tokens.token(signal);
    // Checked after the await too: close() may land while the token is on its way.
    if (closer.signal.aborted) throw FIRESTORE_FAILURES.failure("aborted", S.closed);
    if (current?.bearer !== bearer) {
      const previous = current;
      current = createLane(bearer);
      lanes.add(current);
      if (previous !== null) retire(previous);
    }
    return current;
  }

  /** `request` as it is sent. The closed table comes first: a refused request costs no token and no socket. */
  function wireRequest(request: FirestoreRequest) {
    const built = buildRequest(target, request);
    const params = new URLSearchParams(built.query.map(([name, value]) => [name, value]));
    const url = endpointUrl(
      origin,
      built.path,
      FIRESTORE_FAILURES.refusal,
      built.query.length === 0 ? undefined : params,
    );
    return {
      cap: built.cap,
      sent: { method: built.method, url, ...(built.body === undefined ? {} : { body: built.body }) },
    };
  }

  /** The answer, and the bearer its request carried. */
  async function exchange(
    request: FirestoreRequest,
    signal: AbortSignal,
  ): Promise<{ readonly response: TextResponse; readonly bearer: string }> {
    const { sent, cap } = wireRequest(request);
    const lane = await laneFor(signal);
    lane.inFlight += 1;
    try {
      const response = await lane.node.request({
        ...sent,
        signal,
        maxResponseBytes: cap === "large" ? LIMITS.largeResponseBytes : LIMITS.smallResponseBytes,
      });
      return { response, bearer: lane.bearer };
    } finally {
      lane.inFlight -= 1;
      retire(lane);
    }
  }

  /** The head of an answer whose body is read in parts, and what lets go of its lane, once. */
  async function exchangeInParts(request: DocumentsRequest, signal: AbortSignal) {
    const { sent } = wireRequest(request);
    const lane = await laneFor(signal);
    lane.inFlight += 1;
    let held = true;
    const over = () => {
      if (!held) return;
      held = false;
      lane.inFlight -= 1;
      retire(lane);
    };
    try {
      return { response: await lane.documents().requestInParts({ ...sent, signal }), bearer: lane.bearer, over };
    } catch (error) {
      over();
      throw error;
    }
  }

  /** The failure of a request sent, or asked for, after the client was closed. */
  const closedFailure = (request: FirestoreRequest, context: ErrorContext) =>
    mapTransportFailure(FIRESTORE_FAILURES.failure("aborted", S.closed), { ...context, requestKind: request.kind });

  /**
   * What bounds the waits for one answer: `timed` counts them, and once they took as long as a request may, `signal`
   * aborts as at a deadline. The time in between, when nobody asks for what follows, is not the answer's.
   */
  function waitBound() {
    const late = new AbortController();
    let left = deadlineMs;
    return {
      signal: late.signal,
      async timed<T>(wait: Promise<T>): Promise<T> {
        const started = seams.now();
        const deadline = seams.timeoutSignal(left);
        const onLate = () => late.abort(deadline.reason);
        deadline.addEventListener("abort", onLate, { once: true });
        try {
          return await wait;
        } finally {
          deadline.removeEventListener("abort", onLate);
          left = Math.max(1, left - (seams.now() - started));
        }
      },
    };
  }

  /**
   * Google's refusal, checked for the bearer its request carried too, which a credential that mints one does not hold.
   * The emulator's bearer is a fixed word and no secret.
   */
  const refusal = (response: Refused, bearer: string, context: ErrorContext) =>
    mapGoogleError(
      answerError(response),
      auth.mode === "emulator"
        ? context
        : { ...context, secretForms: [...(context.secretForms ?? []), ...secretForms([bearer])] },
    );

  return {
    mode: auth.mode,
    target,
    async send(request, { signal, context }) {
      if (closer.signal.aborted) {
        throw closedFailure(request, context);
      }
      // One signal for the token wait and the request: the caller's cancel, this client's close, and the deadline.
      const bounded = AbortSignal.any([signal, closer.signal, seams.timeoutSignal(deadlineMs)]);
      let answered: Awaited<ReturnType<typeof exchange>>;
      try {
        answered = await exchange(request, bounded);
      } catch (error) {
        // The request kind lets errors.ts answer a too-large document read with its own sentence.
        throw failure(error, { ...context, requestKind: request.kind });
      }
      const { response, bearer } = answered;
      if (response.status < 200 || response.status > 299) {
        throw refusal(response, bearer, context);
      }
      const answer = parsedAnswer(response.text);
      // A stream that fails after its first element still answers 2xx: its error element names the failure, and the
      // elements before it are never shown as a whole answer.
      if (endsInError(answer)) throw refusal(response, bearer, context);
      return answer;
    },
    async open(request, { signal, context }) {
      if (closer.signal.aborted) throw closedFailure(request, context);
      const sentAs: ErrorContext = { ...context, requestKind: request.kind };
      const { signal: late, timed } = waitBound();
      const bounded = AbortSignal.any([signal, closer.signal, late]);
      const mapped = async <T>(answered: Promise<T>): Promise<T> => {
        try {
          return await answered;
        } catch (error) {
          throw failure(error, sentAs);
        }
      };
      const { response, bearer, over } = await mapped(timed(exchangeInParts(request, bounded)));
      const { status, retryAfter } = response;
      if (status < 200 || status > 299) {
        try {
          const text = await mapped(timed(response.rest(LIMITS.smallResponseBytes)));
          throw refusal({ status, retryAfter, text }, bearer, context);
        } finally {
          over();
        }
      }
      return new AnswerList(
        {
          body: { read: () => mapped(response.read()), close: () => response.close() },
          signal: bounded,
          stopped: () => failure(stoppedBy(bounded), sentAs),
          timed,
          check(value) {
            if (endsInError(value)) throw refusal({ status, retryAfter, parsed: value }, bearer, context);
          },
          over,
        },
        request.kind === "listDocuments" ? "documents" : null,
      );
    },
    close() {
      if (closer.signal.aborted) return;
      closer.abort();
      current = null;
      for (const lane of lanes) lane.close();
      lanes.clear();
      tokens?.close();
    },
  };
}
