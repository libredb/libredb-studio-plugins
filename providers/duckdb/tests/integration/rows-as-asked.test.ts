/**
 * The rows of a large answer are read from DuckDB as Studio asks for them (src/run.ts), so that neither the package nor
 * the engine holds more of a result than is on its way to somebody. Every case runs on the real engine, and what was
 * read of a result is counted in the vectors that were fetched of it: DuckDB makes the rows of a query 2,048 at a time.
 */
import { DuckDBConnection, DuckDBDataChunk, DuckDBPreparedStatement, DuckDBResult } from "@duckdb/node-api";
import { type BatchLimit, encodedRowBytes, type ExecuteAnswer, type ResultSource } from "@libredb/provider-sdk/calls";
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENT_STATEMENTS, answered, callContext, opened, query, refusalOf, rejection } from "../helpers/served";

/** A page of the editor: 500 rows, in batches of a mebibyte. */
const PAGE: BatchLimit = { maxRows: 500, maxBytes: 2 ** 20, measure: encodedRowBytes };

const VECTOR = 2_048;

/** The driver's own, which the tests watch. */
const { fetchChunk } = DuckDBResult.prototype;

type Session = Awaited<ReturnType<typeof opened>>;

let served: Session;
let fetched: Mock<DuckDBResult["fetchChunk"]>;

beforeEach(async () => {
  served = await opened(":memory:");
  fetched = spyOn(DuckDBResult.prototype, "fetchChunk");
});

afterEach(async () => {
  fetched.mockRestore();
  await served.provider.close(served.handle, callContext());
});

function execute(statement: string, runId?: string): Promise<ExecuteAnswer> {
  const request = { statement, page: { unlimited: true as const }, ...(runId === undefined ? {} : { runId }) };
  return served.provider.console.execute(served.handle, request, callContext());
}

/** The one result of a caller's statement. */
async function resultOf(statement: string, runId?: string): Promise<ResultSource> {
  const [result, ...others] = (await execute(statement, runId)).results;
  expect(others).toEqual([]);
  return result!;
}

async function cancel(runId: string): Promise<boolean> {
  return (await served.provider.console.cancel!(served.handle, { runId }, callContext())).cancelled;
}

const rowsOf = async (statement: string) => (await query(served.provider, served.handle, statement)).rows;

/** Every row of `result` that is left, one batch after the other. */
async function readOn(result: ResultSource): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let done = false; !done;) {
    const batch = await result.next({ ...PAGE, maxRows: 100_000 });
    rows.push(...batch.rows);
    done = batch.done;
  }
  return rows;
}

describe("a large result", () => {
  test("is read no further than a page of it needs, and leaves the connection free once it is closed", async () => {
    const result = await resultOf("SELECT i FROM range(50000000) r(i)");

    const page = await result.next(PAGE);

    expect(page.rows).toHaveLength(500);
    expect(page.done).toBe(false);
    expect([result.rowCount, result.runsWhole]).toEqual([undefined, undefined]);
    expect(await result.close()).toEqual({});
    // A part of the result is 10,000 rows at the most.
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(Math.ceil(10_000 / VECTOR));
    expect(await rowsOf("SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("is read whole and in its order by a reader that goes on to its end", async () => {
    const rows = await readOn(await resultOf("SELECT i::INTEGER, 'row ' || i FROM range(100000) r(i)"));

    expect(rows).toHaveLength(100_000);
    expect(rows.every((row, i) => Bun.deepEquals(row, [i, `row ${i}`]))).toBe(true);
  });

  test("of large values is read a few rows at a time", async () => {
    const result = await resultOf("SELECT repeat('x', 100000) AS v FROM range(10) r(i)");
    // The rows of one read are the ones whose texts take 256 KiB in memory, at two bytes a character.
    const sizes: number[] = [];
    for (let done = false; !done;) {
      const batch = await result.next(PAGE);
      sizes.push(batch.rows.length);
      done = batch.done;
    }

    expect(sizes).toEqual([2, 2, 2, 2, 2, 0]);
  });

  test.each([
    ["texts", "t"],
    ["lists", "[t]"],
    ["arrays", "[t]::VARCHAR[1]"],
    ["structs", "{'a': t}"],
    ["maps", "MAP {'a': t}"],
    ["unions", "union_value(a := t)"],
  ])("of %s keeps few of the rows that were read in memory, while their vector is read on", async (_values, value) => {
    const heapMiB = () => {
      Bun.gc(true);
      return process.memoryUsage().heapUsed / 2 ** 20;
    };
    // One vector, of 40 MB.
    const texts = `SELECT repeat('x', 20000) || i AS t FROM range(${VECTOR}) r(i)`;
    const result = await resultOf(`SELECT ${value} AS v FROM (${texts})`);
    await result.next(PAGE);
    const before = heapMiB();

    for (let rows = 0; rows < 1_500;) rows += (await result.next(PAGE)).rows.length;

    expect(heapMiB() - before).toBeLessThan(8);
    expect(fetched).toHaveBeenCalledTimes(1);
    await result.close();
  });

  test("is read in many parts from few copies of a vector's data", async () => {
    const made = spyOn(DuckDBDataChunk.prototype, "getColumnVector");
    try {
      const result = await resultOf(`SELECT [i, i] AS v, repeat('x', 20000) AS t FROM range(${VECTOR}) r(i)`);
      let parts = 0;
      for (let done = false; !done; parts += 1) ({ done } = await result.next(PAGE));

      // A part is the rows whose texts take 256 KiB in memory, 82 MB of them in all. Whoever makes a vector copies its
      // whole column, and the two columns here are made anew for each 8 MiB.
      expect(parts).toBeGreaterThan(VECTOR / 7);
      expect(new Set(made.mock.results.map(({ value }) => value)).size).toBeLessThanOrEqual(2 * 12);
    } finally {
      made.mockRestore();
    }
  });

  test("names its columns as a small one does, a repeated name made unique and the types DuckDB declares", async () => {
    const result = await resultOf("SELECT i AS a, i::VARCHAR AS a FROM range(50000) r(i)");

    expect(result.columns).toEqual([
      { name: "a", type: "BIGINT" },
      { name: "a (2)", type: "VARCHAR" },
    ]);
    expect((await result.next({ ...PAGE, maxRows: 2 })).rows).toEqual([
      ["0", "0"],
      ["1", "1"],
    ]);
    await result.close();
  });

  test("that fails in the middle answers the rows before and then the failure, and the session goes on", async () => {
    // Far enough into the result that DuckDB, which makes a mebibyte of rows ahead, has not come to it.
    const result = await resultOf(
      "SELECT CASE WHEN i = 60000 THEN error('no such reading') ELSE repeat('x', 100) END AS v FROM range(100000) r(i)",
    );
    expect((await result.next(PAGE)).rows).toHaveLength(500);

    const failure = refusalOf(await rejection(readOn(result)));

    expect(failure).toEqual({ kind: "query", message: "Invalid Input Error: no such reading" });
    expect(await result.close()).toEqual({});
    expect(await rowsOf("SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("of a text that goes on after it states no count where a read of it failed", async () => {
    const result = await resultOf(
      "SELECT CASE WHEN i = 60000 THEN error('no such reading') ELSE repeat('x', 100) END AS v FROM range(100000) r(i); CREATE TABLE later (i INTEGER)",
    );
    expect(result.runsWhole).toBe(true);
    await rejection(readOn(result));

    expect(await result.close()).toEqual({});

    expect(await rowsOf("SELECT table_name FROM duckdb_tables()")).toEqual([]);
  });

  test("closed before its end leaves an open transaction as it was", async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
    await query(served.provider, served.handle, "BEGIN");
    await query(served.provider, served.handle, "INSERT INTO t VALUES (1)");
    const result = await resultOf("SELECT i FROM range(50000000) r(i)");
    await result.next(PAGE);
    await result.close();

    await query(served.provider, served.handle, "COMMIT");

    expect(await rowsOf("SELECT i FROM t")).toEqual([{ i: 1 }]);
  });
});

describe("a statement that is more than its rows", () => {
  beforeEach(async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
  });

  test.each([
    [
      "a WITH that writes",
      "WITH added AS (INSERT INTO t SELECT i FROM range(50000) r(i) RETURNING i) SELECT i FROM added",
    ],
    [
      "one behind a string that ends in a backslash",
      String.raw`WITH parts AS (SELECT split_part('a\b', '\', 1) AS p), added AS (INSERT INTO t SELECT i FROM parts, range(50000) r(i) RETURNING i) SELECT i FROM added`,
    ],
    ["a write that returns its rows", "INSERT INTO t SELECT i FROM range(50000) r(i) RETURNING i"],
  ])("%s has written everything although a page of its rows is read", async (_what, statement) => {
    const result = await resultOf(statement);
    expect(result.runsWhole).toBe(true);
    expect((await result.next(PAGE)).rows).toHaveLength(500);

    expect(await result.close()).toEqual({ rowCount: 50_000 });

    expect(await rowsOf("SELECT count(*)::INTEGER AS n FROM t")).toEqual([{ n: 50_000 }]);
  });

  test("the statements after the one that answers run once its rows are read or let go", async () => {
    const result = await resultOf(
      "INSERT INTO t VALUES (1); SELECT i FROM range(50000) r(i); INSERT INTO t VALUES (2)",
    );
    expect(result.runsWhole).toBe(true);
    await result.next(PAGE);

    expect(await result.close()).toEqual({ rowCount: 50_000 });

    expect(await rowsOf("SELECT i FROM t ORDER BY i")).toEqual([{ i: 1 }, { i: 2 }]);
  });

  test.each([{ taken: 0 }, { taken: 1 }])(
    "every row is counted where the close comes during a read, after $taken parts",
    async ({ taken }) => {
      const result = await resultOf("SELECT i FROM range(30000) r(i); SELECT 1");
      for (let at = 0; at < taken; at += 1) await result.next(PAGE);
      const reading = result.next(PAGE);

      expect(await result.close()).toEqual({ rowCount: 30_000 });
      await reading;
    },
  );

  test("a statement that writes no rows runs as well, after a query that would be left where its reader stops", async () => {
    const result = await resultOf("SELECT i FROM range(50000) r(i); CREATE TABLE later (i INTEGER)");
    expect(result.runsWhole).toBe(true);
    await result.next(PAGE);

    expect(await result.close()).toEqual({ rowCount: 50_000 });

    expect(await rowsOf("SELECT i FROM later")).toEqual([]);
  });

  test("bound values are the last statement's, which is then the one that answers", async () => {
    const answer = await query(
      served.provider,
      served.handle,
      "INSERT INTO t VALUES (1); SELECT 'not this one' AS a; SELECT i + ? AS sum FROM t",
      [41],
    );

    expect(answer.rows).toEqual([{ sum: 42 }]);
  });

  test("a failure among those is the failure of the text", async () => {
    const result = await resultOf(
      "SELECT i FROM range(50000) r(i); INSERT INTO t VALUES (1); INSERT INTO t VALUES ('x')",
    );
    await result.next(PAGE);

    const failure = refusalOf(await rejection(result.close()));

    expect(failure.kind).toBe("query");
    expect(failure.message).toStartWith("Conversion Error");
    expect(await rowsOf("SELECT i FROM t")).toEqual([{ i: 1 }]);
  });
});

describe("a text that DuckDB cannot take apart", () => {
  test.each(["", ";", "-- a comment alone"])("%j has no statement, and answers no column and no row", async (text) => {
    expect(await query(served.provider, served.handle, text)).toMatchObject({ fields: [], rows: [], rowCount: 0 });
  });

  test("is refused in the parser's words, and nothing of it runs", async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");

    const failure = refusalOf(await rejection(execute("INSERT INTO t VALUES (1); SELEC 2")));

    expect(failure.kind).toBe("query");
    expect(failure.message).toStartWith('Parser Error: syntax error at or near "SELEC"');
    expect(await rowsOf("SELECT i FROM t")).toEqual([]);
  });
});

describe("the statements of one session", () => {
  test("wait while a result before them is still being read, in the order they came", async () => {
    const result = await resultOf("SELECT i FROM range(100000) r(i)");
    await result.next(PAGE);
    const ended: string[] = [];
    const first = rowsOf("SELECT 'first' AS v").then(() => ended.push("first"));
    const second = rowsOf("SELECT 'second' AS v").then(() => ended.push("second"));
    await Bun.sleep(50);
    expect(ended).toEqual([]);

    await result.close();
    await Promise.all([first, second]);

    expect(ended).toEqual(["first", "second"]);
  });

  test("one that waits is cancelled at once, and the result before it goes on", async () => {
    const result = await resultOf("SELECT i FROM range(100000) r(i)");
    const waiting = rejection(execute("SELECT 1", "waiting"));

    expect(await cancel("waiting")).toBe(true);

    expect(refusalOf(await waiting)).toEqual({ kind: "cancelled", message: "Query was cancelled" });
    expect(await readOn(result)).toHaveLength(100_000);
  });
});

describe("a cancel", () => {
  test("ends a result whose rows are still being made", async () => {
    const result = await resultOf("SELECT i FROM range(50000000) r(i)", "reading");
    await result.next(PAGE);

    expect(await cancel("reading")).toBe(true);

    const failure = refusalOf(await rejection(readOn(result)));
    expect(failure).toEqual({ kind: "cancelled", message: "Query was cancelled" });
    expect(await cancel("reading")).toBe(false);
    expect(await rowsOf("SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("of a text whose rows are read or let go leaves out the statements after them, and says so to whoever closes it", async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
    const result = await resultOf(
      "INSERT INTO t SELECT i FROM range(50000) r(i) RETURNING i; INSERT INTO t VALUES (-1)",
      "text",
    );
    await result.next(PAGE);

    expect(await cancel("text")).toBe(true);

    expect(refusalOf(await rejection(result.close())).kind).toBe("cancelled");
    expect(await rowsOf("SELECT count(*)::INTEGER AS n, min(i)::INTEGER AS least FROM t")).toEqual([
      { n: 50_000, least: 0 },
    ]);
  });

  test("of a statement that has ended says there was nothing to cancel, and its rows are answered", async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
    const result = await resultOf("INSERT INTO t SELECT i FROM range(50000) r(i) RETURNING i", "written");
    await result.next(PAGE);

    expect(await cancel("written")).toBe(false);

    expect(await readOn(result)).toHaveLength(49_500);
  });

  test("that reaches a write as it ends leaves it answered, and a query ends with it", async () => {
    await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
    const cancelled: boolean[] = [];
    const real = DuckDBPreparedStatement.prototype.stream;
    const stream = spyOn(DuckDBPreparedStatement.prototype, "stream").mockImplementation(async function (
      this: DuckDBPreparedStatement,
    ) {
      const result = await real.call(this);
      cancelled.push(await cancel("late"));
      return result;
    });
    try {
      const written = await query(served.provider, served.handle, "INSERT INTO t VALUES (1)", undefined, {
        runId: "late",
      });
      expect(written.rowCount).toBe(1);
      expect(refusalOf(await rejection(execute("SELECT i FROM t", "late"))).kind).toBe("cancelled");
    } finally {
      stream.mockRestore();
    }
    expect(cancelled).toEqual([true, true]);
    expect(await rowsOf("SELECT i FROM t")).toEqual([{ i: 1 }]);
  });
});

describe("closing the session", () => {
  test("stops what is running, what waits and what is still being read, and says why", async () => {
    const result = await resultOf("SELECT i FROM range(50000000) r(i)");
    await result.next(PAGE);
    const waiting = rejection(execute("SELECT 1"));

    await served.provider.close(served.handle, callContext());

    const closed = { kind: "connection", message: "This DuckDB connection was closed." };
    expect(refusalOf(await waiting)).toEqual(closed);
    expect(refusalOf(await rejection(readOn(result)))).toEqual(closed);

    served = await opened(":memory:");
    const running = rejection(execute("SELECT count(*) FROM range(100000000000) r(i)"));
    await Bun.sleep(50);
    await served.provider.close(served.handle, callContext());
    expect(refusalOf(await running)).toEqual(closed);

    served = await opened(":memory:");
  });

  test("waits for the call that is under way on the connection before it closes that", async () => {
    let calls = 0;
    const underWay: number[] = [];
    const { promise: begun, resolve: begin } = Promise.withResolvers<void>();
    const { disconnectSync } = DuckDBConnection.prototype;
    fetched.mockImplementation(async function (this: DuckDBResult) {
      calls += 1;
      begin();
      try {
        return await fetchChunk.call(this);
      } finally {
        calls -= 1;
      }
    });
    const closes = spyOn(DuckDBConnection.prototype, "disconnectSync").mockImplementation(function (
      this: DuckDBConnection,
    ) {
      underWay.push(calls);
      disconnectSync.call(this);
    });
    try {
      const running = rejection(execute("SELECT count(*) FROM range(100000000000) r(i)"));
      await begun;
      await served.provider.close(served.handle, callContext());
      await running;
    } finally {
      closes.mockRestore();
    }

    expect(underWay).toEqual([0, 0]);
    served = await opened(":memory:");
  });

  test("on a statement that was sent just before leaves no database open", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "duckdb-closing-"));
    try {
      const file = path.join(root, "f.duckdb");
      const onFile = await opened(file);
      await query(onFile.provider, onFile.handle, "CREATE TABLE t AS SELECT 1 AS i");
      const request = { statement: "SELECT i FROM t", page: { unlimited: true as const } };
      const sent = onFile.provider.console.execute(onFile.handle, request, callContext()).catch(() => undefined);
      await Promise.all([onFile.provider.close(onFile.handle, callContext()), sent]);

      // Its last changes are in the file and its log is gone, which DuckDB sees to as the last connection is closed.
      expect(existsSync(`${file}.wal`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the agent's read", () => {
  let agent: Session;
  let root = "";

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "duckdb-agent-rows-"));
    const file = path.join(root, "f.duckdb");
    const editor = await opened(file);
    await query(editor.provider, editor.handle, "CREATE TABLE t AS SELECT i FROM range(200000) r(i)");
    await editor.provider.close(editor.handle, callContext());
    agent = await opened(file, { policy: AGENT_STATEMENTS });
    fetched.mockClear();
  });

  afterEach(async () => {
    await agent.provider.close(agent.handle, callContext());
    rmSync(root, { recursive: true, force: true });
  });

  const read = (statement: string, maxRows: number, runId?: string) =>
    agent.provider.console.execute(
      agent.handle,
      {
        statement,
        page: { unlimited: true },
        readOnly: { budget: { maxRows, maxBytes: 262_144 } },
        ...(runId === undefined ? {} : { runId }),
      },
      callContext(),
    );

  test("ends with the first row past its budget", async () => {
    const refused = refusalOf(await rejection(read("SELECT i FROM t", 200)));

    expect(refused).toEqual({
      kind: "row-budget-refusal",
      message: "Read-only execution exceeded the row budget: 201 rows > 200 allowed",
    });
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(Math.ceil(10_000 / VECTOR));
    expect((await answered(await read("SELECT count(*)::INTEGER AS n FROM t", 200))).rows).toEqual([{ n: 200_000 }]);
  });

  test("is stopped by a cancel under its run id", async () => {
    const running = rejection(read("SELECT count(*) FROM range(100000000000) r(i)", 200, "agent"));

    expect(await agent.provider.console.cancel!(agent.handle, { runId: "agent" }, callContext())).toEqual({
      cancelled: true,
    });
    expect(refusalOf(await running).kind).toBe("cancelled");
  });
});
