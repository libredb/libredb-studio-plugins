/**
 * What stops a statement, in the four orders a stop reaches the package: the cancel alone, the call's signal alone, and
 * the two one behind the other, twenty of each with every message 20 ms on its way. What was written is counted at the
 * server, and afterwards nothing of the run is left: no session, no open transaction, no name and no timer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { DDL_SENTENCES } from "../../src/ddl";
import { NOTHING_WRITTEN } from "../../src/lane";
import type { RpcName } from "../../src/rpc";
import { QUERY_SENTENCES } from "../../src/query";
import { RUN_SENTENCES, Runs } from "../../src/runs";
import { WRITE_SENTENCES } from "../../src/write";
import { type Script, stopServers, table } from "../helpers/fake-spanner";
import { callContext, emulatorAt, nextOf, only, openContext, type Opened, opened, refusalOf } from "../helpers/served";

afterEach(stopServers);

const INSERT = "INSERT INTO t (id) VALUES (1)";
const CREATE = "CREATE TABLE t (id INT64) PRIMARY KEY (id)";
const SELECT = "SELECT n FROM t";
const ORDERS = ["cancel", "signal", "cancel then signal", "signal then cancel"] as const;
type Order = (typeof ORDERS)[number];
const TIMES = 20;
const WAY_MS = 20;

/** Waits until the server has met `name` as often as `count`, or for `ms` where it never does. */
async function until(reached: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!reached()) {
    if (Date.now() > end) throw new Error("the server never came to the step");
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(1);
  }
}

interface Stopped {
  readonly cancelled: boolean | undefined;
  readonly told: Awaited<ReturnType<typeof refusalOf>> | undefined;
  readonly warnings: readonly string[];
}

/** Runs `statement`, stops it in `order` once `when` holds, and answers what everybody was told. */
async function stop(on: Opened, statement: string, order: Order, when: () => boolean): Promise<Stopped> {
  const caller = new AbortController();
  const answer = on.execute(statement, { runId: "run" }, { signal: caller.signal }).then(
    ({ warnings }) => ({ warnings: warnings.map(({ message }) => message), told: undefined }),
    async (error: unknown) => ({ warnings: [], told: await refusalOf(Promise.reject(error)) }),
  );
  await until(when);
  let cancelled: Promise<boolean> | undefined;
  for (const step of order.split(" then ")) {
    if (step === "cancel") cancelled = on.cancel("run");
    else caller.abort();
  }
  return { ...(await answer), cancelled: await cancelled };
}

/** Holds that nothing of a run is left on the connection, nor at the server once it is closed. */
async function clean({ fake, session, close }: Opened): Promise<void> {
  await until(() => session.runs.size === 0);
  await close();
  expect(fake.sessions.size).toBe(0);
  expect(fake.open).toBe(0);
  const { named, open, behind } = session.runs as unknown as Record<"named" | "open" | "behind", { size: number }>;
  expect([named.size, open.size, behind.size]).toEqual([0, 0, 0]);
}

const isDefined = (value: boolean | undefined): value is boolean => value !== undefined;

describe.each(ORDERS)("stopped by %s", (order) => {
  const each = async (script: Script, check: (on: Opened) => Promise<void>): Promise<void> => {
    const once = async (): Promise<void> => {
      const on = await opened({ wayMs: WAY_MS, ...script });
      await check(on);
      await clean(on);
    };
    await Promise.all(Array.from({ length: TIMES }, once));
    stopServers();
  };

  test("a query is ended and its session deleted once", async () => {
    await each({ answer: () => ["hold"] }, async (on) => {
      const { cancelled, told } = await stop(on, SELECT, order, () => on.fake.count("ExecuteStreamingSql") === 1);
      expect(told).toEqual({ kind: "cancelled", message: QUERY_SENTENCES.ended });
      if (isDefined(cancelled)) expect(cancelled).toBe(true);
      expect(on.fake.count("DeleteSession")).toBe(1);
    });
  }, 60_000);

  test("a write whose transaction begins is not made", async () => {
    await each({}, async (on) => {
      const { cancelled, told } = await stop(on, INSERT, order, () => on.fake.count("BeginTransaction") === 1);
      expect(told?.kind).toBe("cancelled");
      expect(told?.message).toContain(NOTHING_WRITTEN);
      if (isDefined(cancelled)) expect(cancelled).toBe(true);
      expect(on.fake.count("ExecuteStreamingSql")).toBe(0);
      expect(on.fake.count("Commit")).toBe(0);
      expect(on.fake.written).toEqual([]);
    });
  }, 60_000);

  test("a write whose statement runs is rolled back before its session goes", async () => {
    await each({ answer: () => ["hold"] }, async (on) => {
      const { cancelled, told } = await stop(on, INSERT, order, () => on.fake.count("ExecuteStreamingSql") === 1);
      expect(told).toEqual({ kind: "cancelled", message: WRITE_SENTENCES.rolledBack });
      if (isDefined(cancelled)) expect(cancelled).toBe(true);
      expect(on.fake.written).toEqual([]);
      const names: string[] = on.fake.received.map(({ name }) => name);
      expect(names).toEqual(
        ["BeginTransaction", "ExecuteStreamingSql", "Rollback", "DeleteSession"].slice(0, names.length),
      );
      expect(names).toContain("Rollback");
    });
  }, 60_000);

  test("a write whose commit is out is waited for and told as made", async () => {
    await each({}, async (on) => {
      const { cancelled, told, warnings } = await stop(on, INSERT, order, () => on.fake.count("Commit") === 1);
      expect(told).toBeUndefined();
      expect(warnings).toEqual([WRITE_SENTENCES.made]);
      if (isDefined(cancelled)) expect(cancelled).toBe(false);
      expect(on.fake.written).toEqual([INSERT]);
      expect(on.fake.count("Commit")).toBe(1);
    });
  }, 60_000);

  test.each(["before", "after"] as const)(
    "a write whose commit is out and lost %s it was made is told as not known, and no second commit goes out",
    async (lose) => {
      await each({ fate: (name) => (name === "Commit" ? { lose } : undefined) }, async (on) => {
        const { cancelled, told } = await stop(on, INSERT, order, () => on.fake.count("Commit") === 1);
        expect(told).toEqual({ kind: "query", message: WRITE_SENTENCES.onItsWay });
        if (isDefined(cancelled)) expect(cancelled).toBe(false);
        expect(on.fake.count("Commit")).toBe(1);
        expect(on.fake.written).toHaveLength(lose === "after" ? 1 : 0);
      });
    },
    60_000,
  );

  test("a write that was aborted is not run again", async () => {
    const script: Script = { fate: (name) => (name === "Commit" ? { status: 10, details: "aborted" } : undefined) };
    await each(script, async (on) => {
      const { cancelled, told } = await stop(on, INSERT, order, () => on.fake.count("Commit") === 1);
      expect(told).toEqual({ kind: "cancelled", message: NOTHING_WRITTEN });
      if (isDefined(cancelled)) expect(cancelled).toBe(true);
      expect(on.fake.count("BeginTransaction")).toBe(1);
      expect(on.fake.written).toEqual([]);
    });
  }, 60_000);

  test("a change of the schema is cancelled at the server and told as it", async () => {
    await each({}, async (on) => {
      const { cancelled, told } = await stop(on, CREATE, order, () => on.fake.count("GetOperation") === 1);
      expect(told).toEqual({ kind: "cancelled", message: DDL_SENTENCES.cancelled });
      if (isDefined(cancelled)) expect(cancelled).toBe(true);
      expect(on.fake.count("CancelOperation")).toBe(1);
      expect(on.fake.count("UpdateDatabaseDdl")).toBe(1);
    });
  }, 60_000);

  test("a change of the schema that was over is told as made", async () => {
    await each({ looks: 1, heedsCancel: false }, async (on) => {
      const { cancelled, told, warnings } = await stop(on, CREATE, order, () => on.fake.count("GetOperation") === 1);
      expect(told).toBeUndefined();
      expect(warnings).toEqual([DDL_SENTENCES.made]);
      if (isDefined(cancelled)) expect(cancelled).toBe(false);
    });
  }, 60_000);
});

describe("a stop with nothing sent", () => {
  test.each([SELECT, INSERT, CREATE])("of %p sends nothing", async (statement) => {
    const on = await opened();
    const signal = AbortSignal.abort();
    expect(await refusalOf(on.execute(statement, { runId: "run" }, { signal }))).toEqual({
      kind: "cancelled",
      message: RUN_SENTENCES.neverSent,
    });
    expect(on.fake.received).toEqual([]);
    expect(await on.cancel("run")).toBe(true);
    await clean(on);
  });
});

/** A connection through a relay that can be lost, and then taken again with nothing said until it is let through. */
async function relayed(script: Script = {}) {
  const on = await opened(script);
  const waiting: (() => void)[] = [];
  const sockets = new Set<Socket>();
  let isHeld = false;
  const relay = createServer((near) => {
    const far = connect(on.fake.port, "127.0.0.1");
    for (const socket of [near, far]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => (socket === near ? far : near).destroy());
    }
    const letThrough = () => {
      near.pipe(far);
      far.pipe(near);
    };
    if (isHeld) waiting.push(letThrough);
    else letThrough();
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port } = relay.address() as AddressInfo;
  const { handle: session } = await on.impl.open(openContext({ connection: emulatorAt(port) }));
  const through: Opened = {
    ...on,
    session,
    execute: async (statement, request = {}, call = {}) => {
      const answer = on.impl.console?.execute(
        session,
        { statement, page: { unlimited: true }, ...request },
        callContext(call),
      );
      return (await answer) as Awaited<ReturnType<Opened["execute"]>>;
    },
    cancel: async (runId) =>
      (await on.impl.console?.cancel?.(session, { runId } as never, callContext()))?.cancelled ?? false,
  };
  return {
    on,
    through,
    isWaiting: () => waiting.length > 0,
    lose: () => {
      isHeld = true;
      for (const socket of sockets) socket.destroy();
    },
    letThrough: () => {
      isHeld = false;
      for (const each of waiting) each();
    },
    end: async () => {
      await on.impl.close(session, callContext() as never);
      relay.close();
    },
  };
}

test("a stop while a change of the schema waits for a connection sends nothing", async () => {
  const { on, through, isWaiting, lose, letThrough, end } = await relayed();
  lose();
  // The client has seen the loss by then, so its next call waits for a new connection.
  await Bun.sleep(50);
  const { cancelled, told } = await stop(through, CREATE, "cancel", isWaiting);
  letThrough();
  expect(told).toEqual({ kind: "cancelled", message: RUN_SENTENCES.neverSent });
  expect(cancelled).toBe(true);
  await end();
  expect(on.fake.count("UpdateDatabaseDdl")).toBe(0);
  await clean(on);
});

test("a stop while a write waits for a connection to begin sends nothing and keeps the session", async () => {
  const { on, through, isWaiting, lose, letThrough, end } = await relayed();
  lose();
  await Bun.sleep(50);
  const { cancelled, told } = await stop(through, INSERT, "cancel", isWaiting);
  letThrough();
  expect(told).toEqual({ kind: "cancelled", message: "Nothing was written." });
  expect(cancelled).toBe(true);
  expect(on.fake.count("DeleteSession")).toBe(0);
  await end();
  expect(on.fake.count("BeginTransaction")).toBe(0);
  await clean(on);
});

test("a stop while the commit is about to be asked for again sends no second one", async () => {
  let loseIt = (): void => undefined;
  const { on, through, isWaiting, lose, letThrough, end } = await relayed({
    fate: (name, nth) => {
      if (name !== "Commit" || nth > 1) return undefined;
      loseIt();
      return { lose: "before" };
    },
  });
  loseIt = lose;
  const { cancelled, told } = await stop(through, INSERT, "cancel", isWaiting);
  letThrough();
  expect(told?.message).toBe(WRITE_SENTENCES.onItsWay);
  expect(cancelled).toBe(false);
  await end();
  expect(on.fake.count("Commit")).toBe(1);
  expect(on.fake.written).toEqual([]);
  await clean(on);
});

describe("the end that is not confirmed in time", () => {
  /** A connection whose stops wait 100 ms. */
  const hasty = async (name: RpcName, script: Script = {}): Promise<{ on: Opened; release: () => void }> => {
    const gate = Promise.withResolvers<undefined>();
    const on = await opened({
      ...script,
      fate: (each) => (each === name ? gate.promise : undefined),
    });
    (on.session as { runs: Runs }).runs = new Runs(100);
    return { on, release: () => gate.resolve(undefined) };
  };

  test("of a query says so", async () => {
    const { on, release } = await hasty("DeleteSession", { answer: () => ["hold"] });
    const { cancelled, told } = await stop(on, SELECT, "cancel", () => on.fake.count("ExecuteStreamingSql") === 1);
    expect(told).toEqual({ kind: "query", message: QUERY_SENTENCES.left });
    expect(cancelled).toBe(false);
    expect(on.session.runs.size).toBe(1);
    release();
    await clean(on);
  });

  test("of a statement that writes says that no commit was sent, and none is", async () => {
    const { on, release } = await hasty("Rollback", { answer: () => ["hold"] });
    const { cancelled, told } = await stop(on, INSERT, "cancel", () => on.fake.count("ExecuteStreamingSql") === 1);
    expect(told).toEqual({ kind: "query", message: WRITE_SENTENCES.notConfirmed });
    expect(cancelled).toBe(false);
    release();
    await clean(on);
    expect(on.fake.written).toEqual([]);
    expect(on.fake.count("Commit")).toBe(0);
  });

  test("of a commit says that the write may have been made, also when it is afterwards", async () => {
    const { on, release } = await hasty("Commit");
    const { cancelled, told } = await stop(on, INSERT, "cancel", () => on.fake.count("Commit") === 1);
    expect(told).toEqual({ kind: "query", message: WRITE_SENTENCES.onItsWay });
    expect(cancelled).toBe(false);
    release();
    await clean(on);
    expect(on.fake.written).toEqual([INSERT]);
  });

  test("of a change of the schema names its operation", async () => {
    const { on, release } = await hasty("CancelOperation");
    const { cancelled, told } = await stop(on, CREATE, "cancel", () => on.fake.count("GetOperation") === 1);
    expect(told?.message).toMatch(/has not confirmed it\. Operation libredb_[0-9a-f]{32}\.$/);
    expect(cancelled).toBe(false);
    release();
    await clean(on);
  });
});

test("a stop of a schema change whose start is not answered yet does not speak of a cancel", async () => {
  const gate = Promise.withResolvers<undefined>();
  const on = await opened({ fate: (name) => (name === "UpdateDatabaseDdl" ? gate.promise : undefined) });
  (on.session as { runs: Runs }).runs = new Runs(100);
  const { cancelled, told } = await stop(on, CREATE, "cancel", () => on.fake.count("UpdateDatabaseDdl") === 1);
  expect(cancelled).toBe(false);
  expect(told?.message).toMatch(
    /^Spanner has not said what became of the schema change\. It may go on as operation libredb_[0-9a-f]{32}\. Look at/,
  );
  expect(on.fake.count("CancelOperation")).toBe(0);
  gate.resolve(undefined);
  await clean(on);
});

describe("the time limit", () => {
  test("of the connection is named by its length", async () => {
    const on = await opened({ answer: () => ["hold"] }, { statementTimeoutMs: 1_000 });
    const { kind, message } = await refusalOf(on.execute(SELECT));
    expect(kind).toBe("timeout");
    expect(message).toBe(
      `The statement ran longer than the connection's query timeout of 1 s. Raise Query Timeout (ms) on the connection to allow longer ones. ${QUERY_SENTENCES.ended}`,
    );
    await clean(on);
  });

  test("of the call stops a write before its commit", async () => {
    const on = await opened({ answer: () => ["hold"] });
    const { kind, message } = await refusalOf(on.execute(INSERT, {}, { deadlineMs: 100 }));
    expect(kind).toBe("timeout");
    expect(message).toContain(WRITE_SENTENCES.rolledBack);
    expect(on.fake.written).toEqual([]);
    await clean(on);
  });
});

test("the connection's close stops what runs and says so", async () => {
  const on = await opened({ answer: () => ["hold"] });
  const told = refusalOf(on.execute(INSERT));
  await until(() => on.fake.count("ExecuteStreamingSql") === 1);
  await on.close();
  expect(await told).toEqual({
    kind: "connection",
    message: `The connection was closed. ${WRITE_SENTENCES.rolledBack}`,
  });
  expect(on.fake.written).toEqual([]);
  expect(on.fake.sessions.size).toBe(0);
});

test("the close deletes the sessions nothing runs in, also when a run does not end in time", async () => {
  const gate = Promise.withResolvers<undefined>();
  const on = await opened({
    answer: () => ["hold"],
    fate: (name) => (name === "Rollback" ? gate.promise : undefined),
  });
  const [own] = [...on.fake.sessions.keys()];
  const told = refusalOf(on.execute(INSERT));
  await until(() => on.fake.count("ExecuteStreamingSql") === 1);
  const [{ request }] = on.fake.received as unknown as readonly [{ request: { session: string } }];
  const idle = await on.session.sessions.take("own", {
    deadline: Date.now() + 1_000,
    signal: new AbortController().signal,
  });
  on.session.sessions.release(idle);
  expect(own).toBeDefined();
  await on.close();
  expect((await told).message).toBe(`The connection was closed. ${WRITE_SENTENCES.notConfirmed}`);
  expect([...on.fake.sessions.keys()]).toEqual([request.session]);
  gate.resolve(undefined);
}, 20_000);

test("a stop while rows are being read ends the reading with its own words", async () => {
  const on = await opened({
    answer: () => [
      ...table(
        { t: "STRING" },
        Array.from({ length: 300 }, () => ["x".repeat(10_000)]),
      ),
      "hold",
    ],
  });
  const result = only(await on.execute("SELECT t FROM t", { runId: "run" }));
  await nextOf(result);
  const next = refusalOf(nextOf(result));
  expect(await on.cancel("run")).toBe(true);
  expect(await next).toEqual({ kind: "cancelled", message: QUERY_SENTENCES.ended });
  await result.close();
  await clean(on);
});

test("a fifth statement at once is refused and sends nothing", async () => {
  const on = await opened({ answer: () => ["hold"] });
  const running = Array.from({ length: 4 }, (_, at) => refusalOf(on.execute(SELECT, { runId: `run-${at}` })));
  await until(() => on.fake.count("ExecuteStreamingSql") === 4);
  expect(await refusalOf(on.execute(SELECT))).toEqual({ kind: "pool-exhausted", message: RUN_SENTENCES.tooMany });
  expect(on.fake.count("ExecuteStreamingSql")).toBe(4);
  expect(await on.cancel("nobody")).toBe(false);
  expect(await Promise.all([0, 1, 2, 3].map((at) => on.cancel(`run-${at}`)))).toEqual([true, true, true, true]);
  await Promise.all(running);
  await clean(on);
});
