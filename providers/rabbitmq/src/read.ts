/**
 * The editor's execute: one stream read, from the editor text to the nine-column result, one read of the broker, or one
 * peek at a queue's messages.
 *
 * 1. The empty-text and bound-params refusals, then the deadline D = min(the call's time, RABBITMQ_READ_DEADLINE_MS) is
 *    fixed and the run registered under `AbortSignal.any([D, the session's lifetime, the call's signal])`, so a cancel,
 *    D and the session's close all reach every later step through one signal.
 * 2. The request is validated before any I/O; a connection without AMQP port refuses here.
 * 3. The type check: one management GET under one management permit, released before the next step, under the run's
 *    signal, so a Stop, D and the session's close during it end with the same sentences as in the queue; anything but a
 *    stream refuses, because a consume on a queue would take its messages. Where no queue has the name, one more GET
 *    asks whether an exchange does.
 * 4. The read limiter, one read per session and four per process, waited for under D.
 * 5. and 6. The AMQP read, which owns its socket and timers and leaves neither behind.
 * 7. The result.
 *
 * A request with `read` ends after step 2: its management GETs run under the same signal and `broker-read.ts` answers
 * their table, with no AMQP port, no type check and no read slot. So does a request with `peek` (`peek.ts`), whose one
 * POST the signal stops the wait for and never the request (`management/client.ts`).
 *
 * The two permits are never held at once, and every failure on the way ends in the one boundary of errors.ts, so no
 * value this module did not build reaches the caller.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { AmqpDial } from "./amqp/dial";
import { readStream, type StreamReadOutcome } from "./amqp/read-loop";
import { readBroker } from "./broker-read";
import type { AmqpEndpoint, RabbitMQEndpoints } from "./connection-options";
import {
  AMQP_PORT_REQUIRED,
  BROKER_READ_CANCELLED,
  cancelledError,
  exchangeNotStream,
  isOwnError,
  type ManagementFailureContext,
  managementTimeout,
  notAStream,
  ObjectNotFoundError,
  PEEK_CANCELLED,
  PEEK_CANCELLED_BEFORE_SENT,
  peekTimeout,
  QueryCancelledError,
  queryError,
  queueNotStream,
  rabbitmqBoundary,
  READ_CANCELLED_BEFORE_START,
  READ_SLOTS_FULL,
  readPhaseTimeout,
  refusedBeforeSend,
  REQUEST_EMPTY,
  REQUEST_PARAMS,
  VhostAccessError,
} from "./errors";
import { type DeadlineSignalFactory, namedMs, type RabbitMQClock, RABBITMQ_READ_DEADLINE_MS } from "./limits";
import {
  LimiterFullError,
  type LimiterTicket,
  type ProviderLimiter,
  type RunHandle,
  type RunRegistry,
} from "./limiter";
import type { ManagementClient, PeekAsk, PeekedMessage, RouteAnswers, StreamTypeAnswer } from "./management/client";
import { MANAGEMENT_ROUTES, type RouteParts } from "./management/routes";
import { readPeek } from "./peek";
import type { PeekPolicy } from "./peek-policy";
import { parseEditorRequest, type ReadRequest } from "./request";
import { buildReadResult, type QueryResult } from "./results";

/** The `{route}` a read's unexpected failure names: a fixed label, never a URL or a name. */
const STREAM_READ_ROUTE = "the stream read";

export interface ReadDependencies {
  readonly endpoints: RabbitMQEndpoints;
  readonly management: ManagementClient;
  readonly readLimiter: ProviderLimiter;
  readonly runs: RunRegistry;
  readonly lifetime: AbortSignal;
  /** The call's own signal, which aborts at its deadline or when its caller goes. */
  readonly within: AbortSignal;
  /** The call's egress service, which the AMQP dial resolves the broker through. */
  readonly egress: SocketEgress | undefined;
  readonly queryTimeoutMs: number;
  readonly dial: AmqpDial;
  readonly clock: RabbitMQClock;
  readonly deadlineSignal: DeadlineSignalFactory;
  readonly onSkippedBytes?: (view: Uint8Array) => void;
  readonly studioVersion: string | null;
  /** Whether the connection allows a peek; the agent's read has none. */
  readonly peek: PeekPolicy;
}

export async function runRead(
  text: string,
  params: unknown[] | undefined,
  runId: string | undefined,
  deps: ReadDependencies,
): Promise<QueryResult> {
  const endpoint = deps.endpoints.amqp?.display ?? deps.endpoints.management.display;
  try {
    return await read(text, params, runId, deps);
  } catch (error) {
    throw rabbitmqBoundary(error, { site: "read", endpoint, route: STREAM_READ_ROUTE });
  }
}

async function read(
  text: string,
  params: unknown[] | undefined,
  runId: string | undefined,
  deps: ReadDependencies,
): Promise<QueryResult> {
  // After the session's close the lifetime's reason is the session's own closed sentence, and nothing is sent.
  if (deps.lifetime.aborted) throw deps.lifetime.reason;
  if (text.trim() === "") throw refusedBeforeSend(REQUEST_EMPTY);
  if (params !== undefined && params.length > 0) throw refusedBeforeSend(REQUEST_PARAMS);
  const startedAt = deps.clock.now();
  const deadlineMs = Math.min(deps.queryTimeoutMs, RABBITMQ_READ_DEADLINE_MS);
  const run = beginRun(
    deps.runs,
    runId,
    AbortSignal.any([deps.deadlineSignal(deadlineMs), deps.lifetime, deps.within]),
  );
  try {
    const request = parseEditorRequest(text);
    if ("read" in request) {
      const seconds = namedMs(deadlineMs) / 1000;
      const table = await readBroker(request, (route, parts) =>
        checkedGet(deps, route, parts, run.signal, seconds, BROKER_READ_CANCELLED),
      );
      return { ...table, executionTime: deps.clock.now() - startedAt };
    }
    if ("peek" in request) {
      const seconds = namedMs(deadlineMs) / 1000;
      const named = { vhost: request.vhost, name: request.queue };
      const table = await readPeek(request, deps.peek, {
        get: (route, parts) => checkedGet(deps, route, parts, run.signal, seconds, PEEK_CANCELLED_BEFORE_SENT),
        isExchangeName: (error) => isExchangeName(error, named, run.signal, seconds, deps, PEEK_CANCELLED_BEFORE_SENT),
        post: (ask) => sendPeek(deps, named, ask, run.signal, seconds),
      });
      return { ...table, executionTime: deps.clock.now() - startedAt };
    }
    const words: NotStreamWords = {
      queue: (type) => queueNotStream(request.vhost, request.stream, type),
      exchange: exchangeNotStream(request.vhost, request.stream),
    };
    const deadline = { ms: deadlineMs, at: startedAt + deadlineMs };
    const checked = await checkStream(request, words, run.signal, namedMs(deadlineMs) / 1000, deps);
    const outcome = await readCheckedStream(request, checked, words, run.signal, deadline, deps);
    return buildReadResult(outcome, request, deps.clock.now() - startedAt, namedMs(deadlineMs) / 1000);
  } finally {
    run.end();
  }
}

/** What an agent read hands its projection: the read's outcome, how long it took, and its deadline D in ms. */
export interface AgentReadOutcome {
  readonly outcome: StreamReadOutcome;
  readonly executionTime: number;
  readonly deadlineMs: number;
}

/**
 * The agent's read of a request its reader already admitted: steps 1 and 3 to 6 as the editor's execute takes them, under the
 * deadline D = min(queryTimeoutMs, RABBITMQ_READ_DEADLINE_MS) and the session's lifetime and the call's signal, with no run id, so no other
 * caller reaches the run. It answers the read's raw outcome, never a rendered row, and every failure ends in the one
 * boundary of errors.ts, as a read's does.
 */
export async function runAgentRead(request: ReadRequest, deps: ReadDependencies): Promise<AgentReadOutcome> {
  const endpoint = deps.endpoints.amqp?.display ?? deps.endpoints.management.display;
  const deadlineMs = Math.min(deps.queryTimeoutMs, RABBITMQ_READ_DEADLINE_MS);
  try {
    const startedAt = deps.clock.now();
    const signal = AbortSignal.any([deps.deadlineSignal(deadlineMs), deps.lifetime, deps.within]);
    const words: NotStreamWords = {
      queue: (type) => notAStream(request.stream, type),
      exchange: notAStream(request.stream, ""),
    };
    const deadline = { ms: deadlineMs, at: startedAt + deadlineMs };
    const checked = await checkStream(request, words, signal, namedMs(deadlineMs) / 1000, deps);
    const outcome = await readCheckedStream(request, checked, words, signal, deadline, deps);
    return { outcome, executionTime: deps.clock.now() - startedAt, deadlineMs };
  } catch (error) {
    throw rabbitmqBoundary(error, { site: "read", endpoint, route: STREAM_READ_ROUTE });
  }
}

/** What a reader calls a name that is no stream: a queue of another type, or an exchange. */
interface NotStreamWords {
  readonly queue: (type: string) => string;
  readonly exchange: string;
}

/** What the type check leaves for the read: the AMQP port and the stream's replicas. */
interface CheckedStream {
  readonly amqp: AmqpEndpoint;
  readonly replicas: Pick<StreamTypeAnswer, "online" | "members">;
}

/**
 * Steps 2 and 3 of a validated request under `signal`: the AMQP port and the type check. Nothing of the read is sent
 * here, so each refusal of the name is one before send.
 */
async function checkStream(
  request: ReadRequest,
  words: NotStreamWords,
  signal: AbortSignal,
  seconds: number,
  deps: ReadDependencies,
): Promise<CheckedStream> {
  const amqp = deps.endpoints.amqp;
  if (amqp === null) throw refusedBeforeSend(AMQP_PORT_REQUIRED);
  let checked: StreamTypeAnswer;
  try {
    checked = await checkStreamType(deps, request, signal, seconds);
  } catch (error) {
    const named = { vhost: request.vhost, name: request.stream };
    if (await isExchangeName(error, named, signal, seconds, deps)) throw refusedBeforeSend(words.exchange);
    throw error;
  }
  if (checked.type !== "stream") throw refusedBeforeSend(words.queue(checked.type));
  return { amqp, replicas: { online: checked.online, members: checked.members } };
}

/**
 * Steps 4 to 6 under `signal`: the read slot and the read. The consume can have been sent when anything here fails, so
 * no failure is a refusal before send: a stream deleted after its type check whose name an exchange has is a `query`
 * error. `deadline.at` is the instant on `deps.clock` at which the signal's deadline of `deadline.ms` falls.
 */
async function readCheckedStream(
  request: ReadRequest,
  { amqp, replicas }: CheckedStream,
  words: NotStreamWords,
  signal: AbortSignal,
  deadline: { readonly ms: number; readonly at: number },
  deps: ReadDependencies,
): Promise<StreamReadOutcome> {
  const seconds = namedMs(deadline.ms) / 1000;
  try {
    const ticket = await acquireReadSlot(deps.readLimiter, signal, {
      seconds,
      endpoint: amqp.display,
      stream: request.stream,
    });
    try {
      return await readStream({
        endpoint: { ...amqp, egress: deps.egress },
        vhost: request.vhost,
        stream: request.stream,
        from: request.from,
        limit: request.limit,
        signal,
        deadlineSeconds: seconds,
        deadlineAt: deadline.at,
        replicas,
        dial: deps.dial,
        clock: deps.clock,
        studioVersion: deps.studioVersion,
        ...(deps.onSkippedBytes === undefined ? {} : { onSkippedBytes: deps.onSkippedBytes }),
      });
    } finally {
      ticket.release();
    }
  } catch (error) {
    // The question only finds better words for a failure that is already known, so its own failure is not the answer.
    const named = { vhost: request.vhost, name: request.stream };
    const exchange = await isExchangeName(error, named, signal, seconds, deps).catch(() => false);
    throw exchange ? queryError(words.exchange) : error;
  }
}

/**
 * Whether `error`, of the type check, of a peek's check of its queue or of the consume, says that no queue has the name
 * while an exchange does. The sentence for a missing name says the virtual host has no queue, stream or exchange of it,
 * so one GET of the exchange route asks. 4.4 answers a virtual host the user may not use as it answers a missing name,
 * so the GET is sent for both; answered not found, the answer is no. Any other failure of that GET is thrown: where
 * nothing of the read or the peek was sent yet it is the answer, and after a consume the caller answers `error`.
 */
async function isExchangeName(
  error: unknown,
  named: { readonly vhost: string; readonly name: string },
  signal: AbortSignal,
  seconds: number,
  deps: ReadDependencies,
  stopped?: string,
): Promise<boolean> {
  if (!(error instanceof ObjectNotFoundError)) return false;
  try {
    await checkedGet(deps, "exchange", named, signal, seconds, stopped);
    return true;
  } catch (failure) {
    if (failure instanceof ObjectNotFoundError || failure instanceof VhostAccessError) return false;
    throw failure;
  }
}

/** The registry's refusals (a malformed or repeated run id) are Studio's own sentences, carried as own errors. */
function beginRun(runs: RunRegistry, runId: string | undefined, signal: AbortSignal): RunHandle {
  try {
    return runs.begin(runId, signal);
  } catch (error) {
    throw refusedBeforeSend((error as Error).message);
  }
}

/** A Stop or the session's close that ended a wait: the session's own closed sentence, or `stopped`. */
function cancelReason(signal: AbortSignal, stopped = READ_CANCELLED_BEFORE_START): QueryCancelledError | undefined {
  const reason: unknown = signal.reason;
  if (!(reason instanceof QueryCancelledError)) return undefined;
  return isOwnError(reason) ? reason : cancelledError(stopped);
}

/**
 * The type check under the run's signal. The client rejects with the signal's reason as given, so the reason is read
 * here: a Stop or the session's close as in the queue, D as the management timeout of the type check, since no AMQP byte
 * was sent; a failure while the signal is live is the client's own error.
 */
function checkStreamType(
  deps: ReadDependencies,
  request: ReadRequest,
  signal: AbortSignal,
  seconds: number,
): Promise<StreamTypeAnswer> {
  return checkedGet(deps, "stream-type", { vhost: request.vhost, name: request.stream }, signal, seconds);
}

/** One GET under the run's signal, a Stop, D and the session's close read as the type check's; `stopped` words a Stop. */
async function checkedGet<R extends keyof RouteAnswers>(
  deps: ReadDependencies,
  route: R,
  parts: RouteParts,
  signal: AbortSignal,
  seconds: number,
  stopped?: string,
): Promise<RouteAnswers[R]> {
  try {
    return await deps.management.get(route, parts, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
    const cancelled = cancelReason(signal, stopped);
    if (cancelled !== undefined) throw cancelled;
    const context: ManagementFailureContext = {
      endpoint: deps.endpoints.management.display,
      route: MANAGEMENT_ROUTES[route].label,
      scope: MANAGEMENT_ROUTES[route].scope,
      site: "read",
      ...(parts.vhost === undefined ? {} : { vhost: parts.vhost }),
      ...(parts.name === undefined ? {} : { name: parts.name }),
    };
    throw managementTimeout(context, seconds);
  }
}

/** The peek's POST: a Stop, D and the session's close end the wait for it, and say the request is left to finish. */
async function sendPeek(
  deps: ReadDependencies,
  parts: RouteParts,
  ask: PeekAsk,
  signal: AbortSignal,
  seconds: number,
): Promise<readonly PeekedMessage[]> {
  let sent = false;
  try {
    return await deps.management.peek(parts, ask, {
      signal,
      site: "read",
      onSent: () => {
        sent = true;
      },
    });
  } catch (error) {
    if (!signal.aborted) throw error;
    const cancelled = cancelReason(signal, sent ? PEEK_CANCELLED : PEEK_CANCELLED_BEFORE_SENT);
    if (cancelled !== undefined) throw cancelled;
    throw peekTimeout(deps.endpoints.management.display, seconds, sent);
  }
}

/**
 * A full queue refuses at once; a wait that ends by the run's signal says why: the session closing, a cancel, or D,
 * which names the queue as the phase, because the type check's GET was already sent and no AMQP byte was.
 */
async function acquireReadSlot(
  limiter: ProviderLimiter,
  signal: AbortSignal,
  context: { readonly seconds: number; readonly endpoint: string; readonly stream: string },
): Promise<LimiterTicket> {
  try {
    return await limiter.acquire(signal);
  } catch (error) {
    if (error instanceof LimiterFullError) throw queryError(READ_SLOTS_FULL);
    const cancelled = cancelReason(signal);
    if (cancelled !== undefined) throw cancelled;
    throw readPhaseTimeout("queued", context);
  }
}
