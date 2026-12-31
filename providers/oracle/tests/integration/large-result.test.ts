/**
 * Results read as Studio asks for them, through the served record over the fake driver of tests/helpers/served.ts: what
 * is fetched when, where the connection goes, and how a result ends at its last row, a failure, a close, a cancel, an
 * abort, the end of its transaction and the end of its session.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  encodedRowBytes,
  PAGE_MAX_BYTES,
  type ResultSource,
  ROW_QUEUE_BYTES,
} from "@libredb/provider-sdk/calls";
import {
  AGENT_STATEMENTS,
  callContext,
  DB_TYPE,
  EDITOR,
  fake,
  type FakeConnection,
  type FakeTable,
  opened,
  rejection,
  refusalOf,
  resetFake,
  statementsSent,
} from "../helpers/served";

beforeEach(() => {
  resetFake();
});

const ID = { name: "ID", dbType: DB_TYPE.NUMBER, dbTypeName: "NUMBER" };
const DOC = { name: "DOC", dbType: DB_TYPE.CLOB, dbTypeName: "CLOB" };
const ALL = { unlimited: true } as const;

/** `count` rows of one number, more than an answer holds from 10,000 on. */
const numbers = (count: number, onFetch?: FakeTable["onFetch"]): FakeTable => ({
  columns: [ID],
  rows: Array.from({ length: count }, (_, id) => [id]),
  ...(onFetch === undefined ? {} : { onFetch }),
});

const pull = (source: ResultSource, maxRows = 100_000) =>
  source.next({ maxRows, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes, readsNextRowBytes: true });

async function restOf(source: ResultSource): Promise<unknown[]> {
  const read: unknown[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
    const batch = await pull(source);
    read.push(...batch.rows.map(([value]) => value));
    done = batch.done;
  }
  return read;
}

/** An editor's session with `table` answered to a statement, and what one statement of it takes. */
async function reading(
  table: FakeTable,
  statement = "SELECT id FROM t",
  more: { readonly runId?: string; readonly transaction?: true } = {},
) {
  fake.answer = () => ({ table });
  const { provider, handle } = await opened(EDITOR);
  if (more.transaction) await provider.console.transaction?.(handle, { action: "begin" }, callContext());
  const stop = new AbortController();
  const answer = await provider.console.execute(
    handle,
    { statement, page: ALL, ...more },
    { ...callContext(), signal: stop.signal },
  );
  const connection = statementsSent()[0]!.connection;
  const next = (sql: string) => provider.console.execute(handle, { statement: sql, page: ALL, ...more }, callContext());
  const act = (action: "commit" | "rollback" | "state") =>
    provider.console.transaction!(handle, { action }, callContext());
  const cancel = () => provider.console.cancel!(handle, { runId: more.runId! }, callContext());
  const close = () => provider.close(handle, callContext());
  return { provider, handle, answer, source: answer.results[0]!, connection, stop, next, act, cancel, close };
}

/** An `onFetch` that has the fetch at row `from` wait for a break, and says once it is there. */
function heldFrom(from: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const onFetch = async (at: number, _count: number, connection: FakeConnection) => {
    if (at < from) return;
    const held = connection.hold();
    resolve();
    await held;
  };
  return { reached: promise, onFetch };
}

const CANCELLED = { kind: "cancelled", message: "Query was cancelled" };

describe("a result", () => {
  test("that is small is answered whole with its count, and its connection is back before that", async () => {
    const { source, connection } = await reading(numbers(9_999));
    expect(source.rowCount).toBe(9_999);
    expect(connection.fetches).toEqual([100, ...Array.from({ length: 10 }, () => 1000)]);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
    expect(await restOf(source)).toHaveLength(9_999);
  });

  test("that is large is fetched as it is read, every row once and in order, and says its count at its end", async () => {
    const { source, connection } = await reading(numbers(25_000));
    expect(source.rowCount).toBeUndefined();
    expect(source.runsWhole).toBeUndefined();
    const held = connection.fetches.length;
    expect(connection.fetches.reduce((sum, count) => sum + count)).toBe(10_100);
    expect(connection.events).toEqual([]);

    const first = await pull(source, 5_000);
    expect(first.rows).toHaveLength(5_000);
    expect(connection.fetches).toHaveLength(held);

    const rest = await restOf(source);
    expect([...first.rows.map(([id]) => id), ...rest]).toEqual(Array.from({ length: 25_000 }, (_, id) => id));
    expect(connection.events).toEqual(["resultSet.close", "close"]);
    expect(await source.close()).toEqual({ rowCount: 25_000 });
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("is large from 256 KiB on, however few its rows are", async () => {
    const answered = (bytes: number) => ({ columns: [DOC], rows: [["x".repeat(bytes)], ["b"], ["c"]] });
    expect((await reading(answered(ROW_QUEUE_BYTES - 2))).source.rowCount).toBe(3);
    resetFake();
    const { source, connection } = await reading(answered(ROW_QUEUE_BYTES - 1));
    expect(source.rowCount).toBeUndefined();
    expect(connection.fetches).toEqual([2]);
  });

  test("has a row that follows a large one announced, and it is fetched only once it is asked for", async () => {
    const large = "x".repeat(BATCH_MAX_BYTES);
    const { source, connection } = await reading({ columns: [DOC], rows: [["a"], [large], [large], ["b"]] });
    expect(connection.fetches).toEqual([2]);
    expect(await pull(source, 1)).toEqual({ rows: [["a"]], done: false });
    expect(await pull(source)).toEqual({ rows: [[large]], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(connection.fetches).toEqual([2]);
    expect(await pull(source)).toEqual({ rows: [[large]], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(connection.fetches).toEqual([2, 1]);
    expect(await restOf(source)).toEqual(["b"]);
  });

  test("ends with a row past 32 MiB, whose refusal every later read answers, and gives its connection back once", async () => {
    const { source, connection } = await reading({
      columns: [DOC],
      rows: [["x".repeat(BATCH_MAX_BYTES)], ["a"], [undefined], ["c"]],
    });
    await pull(source);
    await pull(source);
    for (let time = 0; time < 2; time += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const refused = refusalOf(await rejection(pull(source)));
      expect(refused).toMatchObject({ kind: "query", message: expect.stringContaining("more than 32 MiB") });
    }
    expect(connection.events).toEqual(["resultSet.close", "close"]);
    expect(await source.close()).toEqual({});
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("whose fetch fails says the driver's words at that read and every later one", async () => {
    const { source, connection } = await reading(
      numbers(25_000, (at) => {
        if (at >= 12_000) throw Object.assign(new Error("ORA-01476: divisor is equal to zero"), { errorNum: 1476 });
      }),
    );
    const told = [await rejection(restOf(source)), await rejection(pull(source))].map(refusalOf);
    expect(told[0]).toMatchObject({ message: "ORA-01476: divisor is equal to zero" });
    expect(told[1]).toEqual(told[0]!);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("whose first rows fail refuses the statement itself, its connection given back", async () => {
    fake.answer = () => ({
      table: numbers(500, (at) => {
        if (at >= 100) throw new Error("ORA-01002: fetch out of sequence");
      }),
    });
    const { provider, handle } = await opened();
    const refused = await rejection(
      provider.console.execute(handle, { statement: "SELECT id FROM t FOR UPDATE", page: ALL }, callContext()),
    );
    expect(refusalOf(refused).message).toBe("ORA-01002: fetch out of sequence");
    expect(statementsSent()[0]?.connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("that is closed early is fetched no more, and its connection goes back once", async () => {
    const { source, connection } = await reading(numbers(25_000));
    const fetched = connection.fetches.length;
    await pull(source, 100);
    expect(await source.close()).toEqual({});
    expect(connection.fetches).toHaveLength(fetched);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("that is closed while a part is fetched has that fetch broken", async () => {
    const { reached, onFetch } = heldFrom(12_000);
    const { source, connection } = await reading(numbers(25_000, onFetch));
    const read = rejection(restOf(source));
    await reached;
    expect(await source.close()).toEqual({});
    await read;
    // Its cursor is ended once the fetch is over, as the driver refuses it before.
    expect(connection.events).toEqual(["break", "ping", "resultSet.close", "close"]);
  });

  test("is asked for by place with each value bounded, and the results a block returned beside are closed", async () => {
    const { provider, handle } = await opened();
    fake.answer = () => ({ implicit: [numbers(3), numbers(20_000)] });
    const answer = await provider.console.execute(handle, { statement: "BEGIN x; END;", page: ALL }, callContext());
    expect(answer.results[0]).toMatchObject({ columns: [], rowCount: 0 });
    const [sent] = statementsSent();
    expect(sent?.options).toMatchObject({
      outFormat: 4001,
      resultSet: true,
      maxLongSize: PAGE_MAX_BYTES + 2,
      keepInStmtCache: false,
    });
    expect(sent?.connection.events).toEqual(["resultSet.close", "resultSet.close", "close"]);
    expect(sent?.connection.fetches).toEqual([]);
  });
});

describe("a cancel", () => {
  test("of a result that waits for its reader sends no break, and its connection goes back at once", async () => {
    const { source, connection, cancel } = await reading(numbers(25_000), "SELECT id FROM t", { runId: "run" });
    expect(await cancel()).toEqual({ cancelled: true });
    await Bun.sleep(0);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
    expect(refusalOf(await rejection(pull(source)))).toMatchObject(CANCELLED);
    expect(refusalOf(await rejection(pull(source)))).toMatchObject(CANCELLED);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
    expect(await cancel()).toEqual({ cancelled: false });
  });

  test("while a part is fetched breaks it, and the connection makes one more round trip before it goes back", async () => {
    const { reached, onFetch } = heldFrom(12_000);
    const { source, connection, cancel } = await reading(numbers(25_000, onFetch), "SELECT id FROM t", {
      runId: "run",
    });
    const read = rejection(restOf(source));
    await reached;
    expect(await cancel()).toEqual({ cancelled: true });
    expect(refusalOf(await read)).toMatchObject(CANCELLED);
    // The close of the cursor makes no round trip, so it may come before the ping.
    expect(connection.events.filter((event) => event !== "resultSet.close")).toEqual(["break", "ping", "close"]);
  });

  test("is what a read says that the end of the session met after it", async () => {
    const { reached, onFetch } = heldFrom(12_000);
    const { source, cancel, close } = await reading(numbers(25_000, onFetch), "SELECT id FROM t", { runId: "run" });
    const read = rejection(restOf(source));
    await reached;
    await Promise.all([cancel(), close()]);
    expect(refusalOf(await read)).toMatchObject(CANCELLED);
  });

  test("by an id used twice ends the later statement, also once the earlier one is over", async () => {
    const { source, next, cancel } = await reading(numbers(25_000), "SELECT id FROM t", { runId: "run" });
    const later = (await next("SELECT id FROM u")).results[0]!;
    await source.close();
    expect(await cancel()).toEqual({ cancelled: true });
    expect(refusalOf(await rejection(pull(later)))).toMatchObject(CANCELLED);
  });

  test("the driver refuses leaves the statement to go on", async () => {
    let connection: FakeConnection | undefined;
    const { promise: reached, resolve } = Promise.withResolvers<void>();
    const { promise: goOn, resolve: letGo } = Promise.withResolvers<void>();
    const { source, cancel } = await reading(
      numbers(25_000, async (at, _count, own) => {
        if (at !== 12_100) return;
        connection = own;
        resolve();
        await goOn;
      }),
      "SELECT id FROM t",
      { runId: "run" },
    );
    const rest = restOf(source);
    await reached;
    connection!.break = () => Promise.reject(new Error("NJS-500"));
    expect(await cancel()).toEqual({ cancelled: false });
    letGo();
    expect(await rest).toHaveLength(25_000);
  });

  test("before the statement has a connection has it never sent", async () => {
    const { provider, handle } = await opened();
    const pool = fake.pools[0]!;
    const { promise: free, resolve: comeFree } = Promise.withResolvers<void>();
    const own = pool.getConnection.bind(pool);
    pool.getConnection = () => free.then(own);
    const running = rejection(
      provider.console.execute(handle, { statement: "DELETE FROM t", runId: "run", page: ALL }, callContext()),
    );
    expect(await provider.console.cancel!(handle, { runId: "run" }, callContext())).toEqual({ cancelled: true });
    comeFree();
    expect(refusalOf(await running)).toMatchObject(CANCELLED);
    expect(statementsSent()).toEqual([]);
    expect(pool.connections.at(-1)?.events).toEqual(["close"]);
  });
});

describe("an abort of the call", () => {
  test("of a statement that waits its turn in a transaction has it never sent, and breaks no other", async () => {
    const { promise: reached, resolve: tell } = Promise.withResolvers<void>();
    const { promise: goOn, resolve: letGo } = Promise.withResolvers<void>();
    const { provider, source, handle, connection } = await reading(
      numbers(25_000, async (at) => {
        if (at !== 12_100) return;
        tell();
        await goOn;
      }),
      "SELECT id FROM t",
      { transaction: true },
    );
    const rest = restOf(source);
    await reached;
    const stop = new AbortController();
    const waiting = rejection(
      provider.console.execute(
        handle,
        { statement: "SELECT id FROM u", page: ALL, transaction: true },
        { ...callContext(), signal: stop.signal },
      ),
    );
    await Bun.sleep(0);
    stop.abort();
    letGo();
    expect(refusalOf(await waiting)).toMatchObject(CANCELLED);
    expect(await rest).toHaveLength(25_000);
    expect(statementsSent()).toHaveLength(1);
    expect(connection.events).toEqual(["resultSet.close"]);
  });

  test("ends a statement that only reads, a leading comment or WITH notwithstanding", async () => {
    for (const statement of ["/* all */ SELECT id FROM t", "with x as (select 1 from dual) select * from x"]) {
      resetFake();
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      const { source, connection, stop } = await reading(numbers(25_000), statement);
      stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(refusalOf(await rejection(pull(source)))).toMatchObject(CANCELLED);
      expect(connection.events).toEqual(["resultSet.close", "close"]);
    }
  });

  test("before the statement has a connection has it never sent", async () => {
    const { provider, handle } = await opened();
    const stop = new AbortController();
    const running = rejection(
      provider.console.execute(
        handle,
        { statement: "SELECT id FROM t", page: ALL },
        { ...callContext(), signal: stop.signal },
      ),
    );
    stop.abort();
    expect(refusalOf(await running)).toMatchObject(CANCELLED);
    expect(statementsSent()).toEqual([]);
  });

  test.each([
    { statement: "UPDATE t SET a = 1" },
    { statement: "WITH FUNCTION f RETURN NUMBER IS BEGIN log; RETURN 1; END; SELECT f FROM dual" },
    {
      statement:
        "with /* two */ procedure p is begin null; end; function f return number is begin p; return 1; end; select f from dual",
    },
  ])("leaves any other to run to its end: $statement", async ({ statement }) => {
    const { provider, handle } = await opened();
    fake.answer = () => "hold";
    const stop = new AbortController();
    void provider.console
      .execute(handle, { statement, page: ALL }, { ...callContext(), signal: stop.signal })
      .catch(() => {});
    await fake.held;
    stop.abort();
    await Bun.sleep(0);
    expect(statementsSent()[0]?.connection.events).toEqual([]);
  });

  test("that comes once the statement is over does nothing", async () => {
    const { connection, stop } = await reading(numbers(3));
    stop.abort();
    await Bun.sleep(0);
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });
});

describe("a transaction", () => {
  test("is committed once the result of its statement was closed, which says the session state", async () => {
    const { source, connection, act, answer } = await reading(numbers(25_000), "SELECT id FROM t", {
      transaction: true,
    });
    expect(answer.sessionState).toBe("in-transaction");
    const committed = act("commit");
    await pull(source);
    expect(connection.events).toEqual([]);
    expect(await source.close()).toEqual({ sessionState: "in-transaction" });
    expect(await committed).toEqual({ sessionState: "not-in-transaction" });
    expect(connection.events).toEqual(["resultSet.close", "commit", "close"]);
  });

  test("has a second statement take its turn beside a result that waits, on the same connection", async () => {
    const { source, connection, next, act } = await reading(numbers(25_000), "SELECT id FROM t", {
      transaction: true,
    });
    fake.answer = () => ({ rowsAffected: 1 });
    expect((await next("UPDATE t SET a = 1")).results[0]?.rowCount).toBe(1);
    expect(statementsSent().map((sent) => sent.connection === connection)).toEqual([true, true]);
    expect(await restOf(source)).toHaveLength(25_000);
    expect(await act("rollback")).toEqual({ sessionState: "not-in-transaction" });
  });

  test("a statement whose break came late does not fail the next one", async () => {
    const late = Promise.withResolvers<void>();
    const { source, connection, stop, next } = await reading(
      // The server had answered this fetch, so a break that comes now is left over.
      numbers(25_000, (at) => (at === 10_100 ? late.promise : undefined)),
      "SELECT id FROM t",
      { transaction: true },
    );
    await pull(source);
    const read = rejection(restOf(source));
    await Bun.sleep(0);
    stop.abort();
    late.resolve();
    expect(refusalOf(await read)).toMatchObject(CANCELLED);
    fake.answer = () => ({ rowsAffected: 7 });
    expect((await next("UPDATE t SET a = 1")).results[0]?.rowCount).toBe(7);
    expect(connection.events.slice(0, 2)).toEqual(["break", "ping"]);
  });

  test("whose commit still waits at the session's close is rolled back, and the commit says so", async () => {
    const { source, connection, act, close } = await reading(numbers(25_000), "SELECT id FROM t", {
      transaction: true,
    });
    const committed = rejection(act("commit"));
    await Bun.sleep(0);
    await close();
    expect(refusalOf(await committed).message).toBe("No active transaction");
    expect(refusalOf(await rejection(pull(source)))).toMatchObject({ kind: "connection" });
    expect(connection.events).toEqual(["resultSet.close", "rollback", "close"]);
  });

  test("still open at the session's close is rolled back once its statement was broken", async () => {
    const { reached, onFetch } = heldFrom(12_000);
    const { source, connection, close } = await reading(numbers(25_000, onFetch), "SELECT id FROM t", {
      transaction: true,
    });
    const read = rejection(restOf(source));
    await reached;
    await close();
    expect(refusalOf(await read)).toMatchObject({ kind: "connection" });
    expect(connection.events).toEqual(["break", "ping", "resultSet.close", "rollback", "close"]);
  });
});

describe("the memory of a result", () => {
  test("is that of the rows being read, and none read before is held while the next one is fetched", async () => {
    // Under Node, which keeps the last value of an async function that waits, where Bun does not.
    const { outputs } = await Bun.build({
      entrypoints: [`${import.meta.dir}/../helpers/large-rows.ts`],
      target: "node",
    });
    const child = Bun.spawn(["node", "--expose-gc", "--max-old-space-size=256", "--input-type=module", "-"], {
      stdin: outputs[0]!,
      stderr: "ignore",
      timeout: 20_000,
    });
    expect(await new Response(child.stdout).text()).toBe('{"rows":8,"held":0}');
  }, 30_000);
});

describe("the session's close", () => {
  test("ends the results that are being read, and their reads say so", async () => {
    const { source, connection, close } = await reading(numbers(25_000));
    await close();
    const refused = refusalOf(await rejection(pull(source)));
    expect(refused).toMatchObject({
      kind: "connection",
      message: "The connection was closed while the statement's result was being read",
    });
    // The pool ends the connection, and none goes back to it meanwhile.
    expect(connection.events).toEqual(["resultSet.close", "end"]);
  });

  test("waits for a connection that is on its way back", async () => {
    const { source, connection, close } = await reading(numbers(25_000));
    const leaving = Promise.withResolvers<void>();
    const own = connection.close.bind(connection);
    connection.close = () => {
      leaving.resolve();
      return own();
    };
    const over = source.close();
    await leaving.promise;
    expect(connection.place).toBe("going back");
    await close();
    await over;
    expect(connection.events).toEqual(["resultSet.close", "close"]);
  });

  test("fails a statement and a fetch that are under way, whose answer the driver never brings", async () => {
    const { reached, onFetch } = heldFrom(12_000);
    const { source, next, close } = await reading(numbers(25_000, onFetch));
    const read = rejection(restOf(source));
    await reached;
    fake.answer = () => "hold";
    const running = rejection(next("DELETE FROM t"));
    await fake.held;
    await close();
    for (const failure of await Promise.all([read, running])) {
      expect(refusalOf(failure)).toMatchObject({ kind: "connection" });
    }
    expect(await source.close()).toEqual({});
    expect(statementsSent().map(({ connection }) => connection.events)).toEqual([
      ["break", "end"],
      ["break", "end"],
    ]);
  });

  test("does not wait for a read of the tree that is under way", async () => {
    const { provider, handle } = await opened();
    fake.answer = () => "hold";
    void provider.objects!.tree!(handle, { action: "containers", parent: [] }, callContext()).catch(() => {});
    await fake.held;
    await provider.close(handle, callContext());
    expect(fake.sent[0]?.connection.events).toEqual(["end"]);
  });
  test("has a statement that waits for a connection never sent", async () => {
    const { provider, handle } = await opened();
    const pool = fake.pools[0]!;
    const { promise: free, resolve: comeFree } = Promise.withResolvers<void>();
    const own = pool.getConnection.bind(pool);
    pool.getConnection = () => free.then(own);
    const running = rejection(
      provider.console.execute(handle, { statement: "DELETE FROM t", page: ALL }, callContext()),
    );
    await provider.close(handle, callContext());
    comeFree();
    expect(refusalOf(await running)).toMatchObject({ kind: "connection" });
    expect(statementsSent()).toEqual([]);
  });
});

describe("an agent's read", () => {
  const read = async (table: FakeTable, budget: { maxRows: number; maxBytes: number }, signal?: AbortSignal) => {
    fake.answer = () => ({ table });
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    return provider.console.execute(
      handle,
      { statement: "SELECT id FROM t", page: ALL, readOnly: { budget } },
      { ...callContext(), ...(signal === undefined ? {} : { signal }) },
    );
  };
  const session = () => fake.standalone[0]!;

  test("takes a result of exactly its rows and bytes, asking for one row more than its budget", async () => {
    const rows = 100;
    const exact = JSON.stringify(Array.from({ length: rows }, (_, id) => ({ ID: id }))).length;
    const answer = await read(numbers(rows), { maxRows: rows, maxBytes: exact });
    expect(answer.results[0]?.rowCount).toBe(rows);
    expect(session().fetches).toEqual([100, 1]);
    resetFake();
    const refused = refusalOf(await rejection(read(numbers(rows), { maxRows: rows, maxBytes: exact - 1 })));
    expect(refused).toMatchObject({
      kind: "byte-budget-refusal",
      message: `Read-only execution exceeded the byte budget: ${exact} bytes > ${exact - 1} allowed`,
    });
  });

  test("is counted over several parts as it is whole", async () => {
    const rows = 2_500;
    const exact = JSON.stringify(Array.from({ length: rows }, (_, id) => ({ ID: id }))).length;
    const answer = await read(numbers(rows), { maxRows: 5_000, maxBytes: exact });
    expect(answer.results[0]?.rowCount).toBe(rows);
    expect(session().fetches).toEqual([100, 1000, 1000, 1000]);
  });

  test("stops at the part that is past its bytes", async () => {
    const refused = await rejection(read(numbers(100_000), { maxRows: 100_000, maxBytes: 5_000 }));
    expect(refusalOf(refused).kind).toBe("byte-budget-refusal");
    expect(session().fetches).toEqual([100, 1000]);
    expect(session().events).toEqual(["resultSet.close", "rollback", "close"]);
  });

  test("has one value bounded near its budget, and a value cut there is past its bytes", async () => {
    const refused = await rejection(
      read({ columns: [DOC], rows: [["a"], [undefined]] }, { maxRows: 10, maxBytes: 100_000 }),
    );
    expect(statementsSent()[0]?.options.maxLongSize).toBe(265_536);
    expect(refusalOf(refused)).toMatchObject({
      kind: "byte-budget-refusal",
      message: "Read-only execution exceeded the byte budget: 132768 bytes > 100000 allowed",
    });
  });

  test("of a budget past 32 MiB refuses a row past that as an editor's read does", async () => {
    const refused = await rejection(
      read({ columns: [DOC], rows: [[undefined]] }, { maxRows: 10, maxBytes: 2 * PAGE_MAX_BYTES }),
    );
    expect(statementsSent()[0]?.options.maxLongSize).toBe(PAGE_MAX_BYTES + 2);
    expect(refusalOf(refused)).toMatchObject({ kind: "query", message: expect.stringContaining("more than 32 MiB") });
  });

  test("gives each part what is left of its time", async () => {
    const left: number[] = [];
    await read(
      numbers(2_500, async (_at, _count, connection) => {
        left.push(connection.callTimeout);
        await Bun.sleep(5);
      }),
      { maxRows: 5_000, maxBytes: 1_000_000 },
    );
    expect(left).toHaveLength(4);
    expect(left.toSorted((a, b) => b - a)).toEqual(left);
    expect(left[0]! - left[3]!).toBeGreaterThanOrEqual(10);
  });

  test("has a part after its time still sent under a deadline, as 0 would be none", async () => {
    fake.answer = () => ({ table: numbers(2_500, () => Bun.sleep(60)) });
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    const budget = { maxRows: 5_000, maxBytes: 1_000_000 };
    await provider.console.execute(
      handle,
      { statement: "SELECT id FROM t", page: ALL, readOnly: { budget } },
      { ...callContext(), deadline: Date.now() + 50 },
    );
    expect(session().callTimeout).toBe(1);
  });

  test("aborted while its session opened sends nothing", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    const stop = new AbortController();
    const open = fake.standalone.length;
    const refused = rejection(
      provider.console.execute(
        handle,
        { statement: "SELECT id FROM t", page: ALL, readOnly: { budget: { maxRows: 5, maxBytes: 1_000 } } },
        { ...callContext(), signal: stop.signal },
      ),
    );
    // oxlint-disable-next-line no-await-in-loop -- until it opens.
    for (let turn = 0; turn < 1_000 && fake.standalone.length === open; turn += 1) await Promise.resolve();
    stop.abort();
    expect(refusalOf(await refused)).toMatchObject(CANCELLED);
    expect(statementsSent()).toEqual([]);
    expect(session().events).toEqual(["rollback", "close"]);
  });

  test("is broken by an abort of the call", async () => {
    const { reached, onFetch } = heldFrom(100);
    const stop = new AbortController();
    const refused = rejection(read(numbers(2_500, onFetch), { maxRows: 5_000, maxBytes: 1_000_000 }, stop.signal));
    await reached;
    stop.abort();
    await refused;
    expect(session().events).toEqual(["break", "resultSet.close", "rollback", "close"]);
  });
});
