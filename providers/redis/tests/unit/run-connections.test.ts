/**
 * The connections a session's runs are read on (src/run-connections.ts), over the stand-in driver: which one a run has,
 * who waits for one, and when one closes. The integration tests hold the same over real sockets.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { buildRedisConnectionOptions } from "../../src/connection-options";
import { CancelledError, ConnectionError, RefusedBeforeSendError } from "../../src/kinds";
import type { RedisClientHold } from "../../src/client";
import { RUN_CONNECTION_IDLE_MS, RUN_CONNECTIONS_MAX, RunConnection } from "../../src/run-connections";
import { closeRedisSession, executeRedis, openRedisSession, type RedisSession } from "../../src/session";
import { answerRows } from "../helpers/answer-rows";
import { testCall } from "../helpers/call";
import { redisInput } from "../helpers/connection";
import { FakeRedisServer } from "../helpers/fake-ioredis";

let server: FakeRedisServer;
let session: RedisSession;

beforeEach(async () => {
  server = new FakeRedisServer();
  session = await openRedisSession(server.driver, buildRedisConnectionOptions(redisInput()), false, testCall());
});

afterEach(() => {
  jest.useRealTimers();
});

const run = async (call = testCall()) => (await answerRows(await executeRedis(session, "GET k", call))).rows;
const refusal = (call = testCall()): Promise<Error> =>
  run(call).then(
    () => new Error("the run resolved"),
    (error: Error) => error,
  );
/** Whether each connection but the session's own client is closed, in the order they were made. */
const closed = (): boolean[] => server.clients.slice(1).map(({ disconnected }) => disconnected);

/** Holds every command at the server until the answer is called. */
function holdCommands(): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.beforeCommand = (command) => (command === "GET" ? promise : undefined);
  return resolve;
}

describe("the connections of a session's runs", () => {
  test("are opened once and never again, in the session's database, and waited on as long as the call lasts", async () => {
    await run();
    const { createReplyDecoder, retryStrategy, ...options } = server.options[1]!;
    expect(createReplyDecoder).toBeFunction();
    expect(retryStrategy?.(1)).toBeNull();
    expect(options).toMatchObject({ enableOfflineQueue: false, maxRetriesPerRequest: 0, readOnly: true });
    expect(options).not.toContainAnyKeys(["db", "commandTimeout"]);
  });

  test("one that no run uses is used by the next, and closes after a while", async () => {
    jest.useFakeTimers();
    await run();
    await run();
    expect(closed()).toEqual([false]);
    jest.advanceTimersByTime(RUN_CONNECTION_IDLE_MS - 1);
    await run();
    jest.advanceTimersByTime(RUN_CONNECTION_IDLE_MS - 1);
    expect(closed()).toEqual([false]);
    jest.advanceTimersByTime(1);
    expect(closed()).toEqual([true]);
    expect(await run()).toEqual([{ result: "hello-world" }]);
    expect(closed()).toEqual([true, false]);
  });

  test("one in use is not closed for having waited before", async () => {
    jest.useFakeTimers();
    await run();
    const release = holdCommands();
    const running = run();
    while (server.calls.filter(({ command }) => command === "GET").length < 2) {
      // oxlint-disable-next-line no-await-in-loop -- each turn lets the run take its next step.
      await Promise.resolve();
    }
    jest.advanceTimersByTime(2 * RUN_CONNECTION_IDLE_MS);
    expect(closed()).toEqual([false]);
    release();
    expect(await running).toEqual([{ result: "hello-world" }]);
  });

  test("one whose run ended stays open where that run's call is stopped later", async () => {
    const call = testCall();
    await run(call);
    call.controller.abort();
    await run();
    expect(closed()).toEqual([false]);
  });

  test("one the server closed meanwhile is not used again", async () => {
    await run();
    server.disconnectClients();
    expect(await run()).toEqual([{ result: "hello-world" }]);
    expect(closed()).toEqual([true, false]);
  });

  test("one that could not be opened leaves its place to the next run", async () => {
    server.connectFailure = [new Error("connect ECONNREFUSED")];
    const failures = await Promise.all(Array.from({ length: RUN_CONNECTIONS_MAX + 2 }, () => refusal()));
    for (const failure of failures) expect(failure).toBeInstanceOf(ConnectionError);
    server.connectFailure = null;
    expect(await run()).toEqual([{ result: "hello-world" }]);
  });

  test("runs past the most there are wait in line, first come first served", async () => {
    const release = holdCommands();
    const first = Array.from({ length: RUN_CONNECTIONS_MAX }, () => run());
    const order: number[] = [];
    const later = [1, 2, 3].map((place) => run().then(() => order.push(place)));
    release();
    await Promise.all([...first, ...later]);
    expect(order).toEqual([1, 2, 3]);
    expect(server.clients).toHaveLength(RUN_CONNECTIONS_MAX + 1);
  });

  test("a run stopped as it is given one sends nothing, and gives it on", async () => {
    const release = holdCommands();
    const first = Array.from({ length: RUN_CONNECTIONS_MAX }, () => executeRedis(session, "GET k", testCall()));
    const call = testCall();
    const stopped = refusal(call);
    // The first connection given back is the waiting run's from then on.
    const { giveBack } = session.runs;
    session.runs.giveBack = (connection, scope) => {
      giveBack.call(session.runs, connection, scope);
      call.controller.abort();
    };
    release();
    await Promise.all(first);
    const error = await stopped;
    expect(error).toBeInstanceOf(CancelledError);
    expect(error.message).toBe("The caller stopped the call before Redis was connected, so nothing was sent.");
    expect(server.calls.filter(({ command }) => command === "GET")).toHaveLength(RUN_CONNECTIONS_MAX);
    expect(await run()).toEqual([{ result: "hello-world" }]);
    expect(server.clients).toHaveLength(RUN_CONNECTIONS_MAX + 1);
  });

  test("a run stopped just before one is given back leaves it to the next", async () => {
    const release = holdCommands();
    const first = Array.from({ length: RUN_CONNECTIONS_MAX }, () => run());
    const call = testCall();
    const stopped = refusal(call);
    const { giveBack } = session.runs;
    session.runs.giveBack = (connection, scope) => {
      call.controller.abort();
      giveBack.call(session.runs, connection, scope);
    };
    release();
    await Promise.all(first);
    expect(await stopped).toBeInstanceOf(CancelledError);
    const releaseAgain = holdCommands();
    const second = Array.from({ length: RUN_CONNECTIONS_MAX }, () => run());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.calls.filter(({ command }) => command === "GET")).toHaveLength(2 * RUN_CONNECTIONS_MAX);
    releaseAgain();
    await Promise.all(second);
  });

  test("close with the session, and the runs that wait for one or for its opening are refused", async () => {
    await run();
    const release = holdCommands();
    const running = Array.from({ length: RUN_CONNECTIONS_MAX - 1 }, () => refusal());
    // Every one of them waits at the server, the first run's GET before them.
    while (server.calls.filter(({ command }) => command === "GET").length < RUN_CONNECTIONS_MAX) {
      // oxlint-disable-next-line no-await-in-loop -- each turn lets the stand-in take its next step.
      await Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    server.connectGate = promise;
    const opening = refusal();
    const waiting = refusal();
    await closeRedisSession(session);
    expect(await waiting).toBeInstanceOf(RefusedBeforeSendError);
    resolve();
    expect(await opening).toBeInstanceOf(RefusedBeforeSendError);
    release();
    for (const error of await Promise.all(running)) expect(error.message).toBe("Redis error: Connection is closed.");
    expect(closed().every(Boolean)).toBe(true);
  });

  test("leave no timer behind once the session is closed", async () => {
    jest.useFakeTimers();
    await run();
    expect(jest.getTimerCount()).toBe(1);
    await closeRedisSession(session);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("close with the session where a scope keeps one", async () => {
    await answerRows(await executeRedis(session, "MULTI", testCall(), "scope"));
    expect(closed()).toEqual([false]);
    await closeRedisSession(session);
    expect(closed()).toEqual([true]);
  });
});

describe("one connection", () => {
  /** A connection over a client the driver still calls ready, as it does until its socket is gone. */
  function connected() {
    const connection = new RunConnection();
    const stream = { writable: true, destroyed: false, destroy: () => (stream.destroyed = true) };
    connection.hold = { client: { status: "ready", stream, disconnect: () => {} } } as unknown as RedisClientHold;
    return { connection, stream };
  }

  test("is not used once it was closed here, whatever its driver says, and its socket is let go of", () => {
    const { connection, stream } = connected();
    expect(connection.usable).toBe(true);
    connection.close();
    expect([connection.usable, stream.destroyed]).toEqual([false, true]);
  });

  test("is not used once the server ended it", () => {
    const { connection, stream } = connected();
    stream.writable = false;
    expect(connection.usable).toBe(false);
  });
});
