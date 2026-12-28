/**
 * A transaction that a text leaves open, and the scope that Studio ends after each request. Everybody who uses a session
 * shares its one connection, so what is sent while a transaction is open on it would run inside that and be undone with
 * it. The connection is therefore the scope's whose text may have begun one until that scope has ended (`Turns` in
 * src/run.ts), and the end of any other scope waits for nobody.
 */
import { DuckDBPreparedStatement } from "@duckdb/node-api";
import { encodedRowBytes, type ExecuteAnswer, type ResultSource } from "@libredb/provider-sdk/calls";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { answered, callContext, opened, query, refusalOf, rejection } from "../helpers/served";

const PAGE = { maxRows: 500, maxBytes: 2 ** 20, measure: encodedRowBytes };

let served: Awaited<ReturnType<typeof opened>>;

beforeEach(async () => {
  served = await opened(":memory:");
  await query(served.provider, served.handle, "CREATE TABLE t (i INTEGER)");
});

afterEach(async () => {
  await served.provider.close(served.handle, callContext());
});

function execute(statement: string, scope?: string): Promise<ExecuteAnswer> {
  const request = { statement, page: { unlimited: true as const }, ...(scope === undefined ? {} : { scope }) };
  return served.provider.console.execute(served.handle, request, callContext());
}

/** Runs `statement` in `scope` to its end. */
const run = async (statement: string, scope?: string) => (await answered(await execute(statement, scope))).rows;

const end = async (scope: string) =>
  (await served.provider.console.endScope!(served.handle, { scope }, callContext())).openTransaction;

/** What the table holds, in the order it was written. */
const written = async () => (await run("SELECT i FROM t ORDER BY rowid", "looking")).map(({ i }) => i);

/** A result of 100,000 rows of which one page is read, so that it has the connection until it is read on or closed. */
async function pageOf(scope: string): Promise<ResultSource> {
  const [result] = (await execute("SELECT i FROM range(100000) r(i)", scope)).results;
  expect((await result!.next(PAGE)).rows).toHaveLength(500);
  return result!;
}

describe("the end of a scope", () => {
  test.each<[string, () => Promise<unknown>]>([
    ["where none was open so far", async () => {}],
    ["nor after one that its scope's end rolled back", () => run("BEGIN", "before").then(() => end("before"))],
    ["nor after one of a text without a scope", () => run("BEGIN").then(() => end("before"))],
    ["nor after one that its scope ended itself", () => run("BEGIN; COMMIT", "before").then(() => end("before"))],
  ])("that began no transaction waits for nobody's rows, %s", async (_when, before) => {
    await before();
    await run("SELECT 1", "first");
    const page = await pageOf("second");

    expect(await end("first")).toBe("none");

    await page.close();
  });

  test("that began no transaction waits for nobody's transaction", async () => {
    await run("SELECT 1", "first");
    await run("BEGIN; INSERT INTO t VALUES (1)", "second");

    expect(await end("first")).toBe("none");

    expect(await end("second")).toBe("rolled-back");
  });

  test("rolls back what its texts left open, and says so", async () => {
    await run("BEGIN; INSERT INTO t VALUES (1)", "first");

    expect(await end("first")).toBe("rolled-back");

    expect(await written()).toEqual([]);
  });

  test("whose texts ended their transaction finds none", async () => {
    await run("BEGIN; INSERT INTO t VALUES (1); COMMIT", "first");

    expect(await end("first")).toBe("none");

    expect(await written()).toEqual([1]);
  });

  test("rolls back one that an EXPLAIN ANALYZE began", async () => {
    await run("EXPLAIN ANALYZE BEGIN", "first");
    await run("INSERT INTO t VALUES (1)", "first");

    expect(await end("first")).toBe("rolled-back");

    expect(await written()).toEqual([]);
  });

  test("waits for a text of its own that is still under way", async () => {
    const page = await pageOf("reading");
    const beginning = run("BEGIN; INSERT INTO t VALUES (1)", "first");
    const ended = end("first");
    await page.close();
    await beginning;

    expect(await ended).toBe("rolled-back");

    expect(await written()).toEqual([]);
  });

  test("rolls back what a text without a scope left open, which no other end comes for", async () => {
    await run("BEGIN; INSERT INTO t VALUES (1)");

    expect(await end("first")).toBe("rolled-back");

    expect(await written()).toEqual([]);
  });

  test("whose rollback fails says so and leaves the connection to the others, and the next end rolls it back", async () => {
    await run("BEGIN; INSERT INTO t VALUES (1)", "first");
    const stream = spyOn(DuckDBPreparedStatement.prototype, "stream");
    stream.mockImplementationOnce(() => Promise.reject(new Error("IO Error: the disk is gone")));
    try {
      expect(refusalOf(await rejection(end("first"))).message).toContain("IO Error: the disk is gone");
    } finally {
      stream.mockRestore();
    }

    await run("INSERT INTO t VALUES (2)", "second");
    expect(await end("second")).toBe("rolled-back");

    expect(await written()).toEqual([]);
  });
});

describe("while a scope may have a transaction open", () => {
  test("what another one sends waits for its end, and is not undone with it", async () => {
    await run("BEGIN; INSERT INTO t VALUES (1)", "first");
    const second = run("INSERT INTO t VALUES (2)", "second");

    expect(await end("first")).toBe("rolled-back");
    await second;

    expect(await end("second")).toBe("none");
    expect(await written()).toEqual([2]);
  });

  test("its own texts come before those that wait", async () => {
    await run("BEGIN", "script");
    const other = run("INSERT INTO t VALUES (3)", "other");
    await run("INSERT INTO t VALUES (1)", "script");
    await run("INSERT INTO t VALUES (2)", "script");
    await run("COMMIT", "script");

    expect(await end("script")).toBe("none");
    await other;

    expect(await written()).toEqual([1, 2, 3]);
  });

  test("a reading of the catalog waits as well, and shows nothing that is undone", async () => {
    await run("BEGIN; CREATE TABLE undone (i INTEGER)", "first");
    const reading = served.session.getTableStats();

    expect(await end("first")).toBe("rolled-back");

    expect(JSON.stringify(await reading)).not.toContain("undone");
  });

  test("the session closes at once, and who waits is told so", async () => {
    await run("BEGIN", "first");
    const waiting = rejection(run("SELECT 1", "second"));

    await served.provider.close(served.handle, callContext());

    expect(refusalOf(await waiting).message).toBe("This DuckDB connection was closed.");
    served = await opened(":memory:");
  });
});
