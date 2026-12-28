/**
 * A database that DuckDB gives up. After a failure it cannot undo, a commit that ran out of memory for one, DuckDB
 * answers no statement on the database any more, and opens the file anew only once nothing in the process holds it. The
 * package has every session on it let go and open it again, so that one statement does not end the database for
 * everybody until Studio is started again (`openDuckDBClient` in src/driver.ts).
 *
 * The failure here is the real one: 100,000 keyed rows in the 4 MiB that a server of 32 MiB gives DuckDB. They fit
 * while they are inserted, and not into the index that the commit writes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { DuckDBConnection } from "@duckdb/node-api";
import { SharedMemory } from "../../src/memory";
import { callContext, opened, query, refusalOf, rejection } from "../helpers/served";

const PAGE = { maxRows: 500, maxBytes: 2 ** 20, measure: encodedRowBytes };

/** An insert whose commit DuckDB cannot finish within 4 MiB. */
const TOO_MUCH = "INSERT INTO keyed SELECT i, md5(i::VARCHAR) FROM range(100000) r(i)";

/** How the other sessions on the database are told what became of it. */
const OPEN_AGAIN = "DuckDB gave the database up after another statement on it failed.";

/** How that goes on for a statement that changed nothing, and for one that may have. */
const SEND_AGAIN = "This statement did not run to its end and can be sent again.";
const LOOK_FIRST = "This statement had begun, so look at what it changed before you send it again.";

/** A query that runs until it is stopped. */
const ENDLESS = "SELECT count(*) FROM range(100000000000) r(i)";

const CONTAINERS = { action: "containers" } as const;

type Session = Awaited<ReturnType<typeof opened>> & { readonly memory: SharedMemory };

let root = "";
let open: Session[] = [];

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "duckdb-given-up-"));
});

afterEach(async () => {
  mock.restore();
  await Promise.all(open.map(({ provider, handle }) => provider.close(handle, callContext())));
  open = [];
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function session(file: string, memory: SharedMemory): Promise<Session> {
  const served = { ...(await opened(file, { memory })), memory };
  open.push(served);
  return served;
}

/** Two sessions on one file that holds a row, in a server of 32 MiB. */
async function twoSessions(name: string): Promise<[Session, Session]> {
  const memory = new SharedMemory(32 * 2 ** 20);
  const file = path.join(root, `${name}.duckdb`);
  const sessions: [Session, Session] = [await session(file, memory), await session(file, memory)];
  await query(sessions[0].provider, sessions[0].handle, "CREATE TABLE keyed (id BIGINT PRIMARY KEY, v VARCHAR)");
  await query(sessions[0].provider, sessions[0].handle, "INSERT INTO keyed VALUES (-1, 'kept')");
  return sessions;
}

const rowsOf = async ({ provider, handle }: Session, sql: string) => (await query(provider, handle, sql)).rows;

const execute = ({ provider, handle }: Session, statement: string, scope?: string) =>
  provider.console.execute(
    handle,
    { statement, page: { unlimited: true }, ...(scope === undefined ? {} : { scope }) },
    callContext(),
  );

const endOf = async ({ provider, handle }: Session, scope: string) =>
  (await provider.console.endScope!(handle, { scope }, callContext())).openTransaction;

const failureOf = async (served: Session, sql: string) =>
  refusalOf(await rejection(query(served.provider, served.handle, sql)));

/** Has DuckDB give up the database of `served` where no statement of a session fails for it. */
async function giveUp(served: Session): Promise<void> {
  const { client } = served.session as unknown as { client: { connections: Promise<{ settings: DuckDBConnection }> } };
  await expect((await client.connections).settings.run(TOO_MUCH)).rejects.toThrow("Failed to commit");
}

describe("a database that DuckDB gives up", () => {
  test("the one whose statement failed is told with its failure, and goes on with all that was committed", async () => {
    const [first] = await twoSessions("own");

    const failure = await failureOf(first, TOO_MUCH);

    expect(failure.kind).toBe("query");
    expect(failure.message).toStartWith("TransactionContext Error: Failed to commit");
    expect(failure.message).toContain("This server gives its DuckDB databases 4 MB of memory together.");
    expect(failure.message).toEndWith(
      "DuckDB gave the database up. The file is open again with all that was committed. An open transaction was rolled back, and the settings, temporary tables and attached databases of its sessions are gone.",
    );
    expect(await rowsOf(first, "SELECT id::INTEGER AS id, v FROM keyed")).toEqual([{ id: -1, v: "kept" }]);
    // A failure after that is only its statement's.
    expect((await failureOf(first, "SELECT nope")).message).not.toContain("gave the database up");
  });

  test("another session on the file is told once at its next statement, which is not run, and nothing of that failure", async () => {
    const [first, second] = await twoSessions("other");
    await failureOf(first, TOO_MUCH);

    const told = await failureOf(second, "INSERT INTO keyed VALUES (1, 'not run')");

    expect(told.kind).toBe("connection");
    expect(told.message).toStartWith(OPEN_AGAIN);
    expect(told.message).toEndWith(SEND_AGAIN);
    expect(told.message).not.toContain("Error");
    await query(second.provider, second.handle, "INSERT INTO keyed VALUES (2, 'run')");
    expect(await rowsOf(first, "SELECT v FROM keyed ORDER BY id")).toEqual([{ v: "kept" }, { v: "run" }]);
  });

  test("one that reads the catalog in between is still told at its next statement", async () => {
    const [first, second] = await twoSessions("catalog");
    await failureOf(first, TOO_MUCH);

    const tree = second.provider.objects?.tree;
    if (tree === undefined) throw new Error("the tree is not served");
    expect(await tree(second.handle, CONTAINERS, callContext())).toMatchObject({
      containers: [{ name: "catalog" }],
    });

    expect((await failureOf(second, "SELECT 1")).message).toStartWith(OPEN_AGAIN);
    expect(await rowsOf(second, "SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("one that was reading a result is told by its next read, and not again", async () => {
    const [first, second] = await twoSessions("reading");
    const [result] = (await execute(second, "SELECT i FROM range(100000) r(i)")).results;
    expect((await result!.next(PAGE)).rows).toHaveLength(500);
    await failureOf(first, TOO_MUCH);

    // What was read before the failure is answered first.
    const told = refusalOf(
      await rejection(
        (async () => {
          for (;;) await result!.next({ ...PAGE, maxRows: 10_000 });
        })(),
      ),
    );

    expect(told.kind).toBe("connection");
    expect(told.message).toStartWith(OPEN_AGAIN);
    expect(await rowsOf(second, "SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("a statement that is running or waits on another session is stopped with the same words", async () => {
    const [first, second] = await twoSessions("running");
    const running = rejection(execute(second, ENDLESS));
    const waiting = rejection(execute(second, "INSERT INTO keyed VALUES (1, 'not run')"));
    await failureOf(first, TOO_MUCH);

    for (const { message } of [refusalOf(await running), refusalOf(await waiting)]) {
      expect(message).toStartWith(OPEN_AGAIN);
      expect(message).toEndWith(SEND_AGAIN);
    }
    expect(await rowsOf(second, "SELECT v FROM keyed")).toEqual([{ v: "kept" }]);
  });

  test("a text that wrote before it was stopped is told to look before it is sent again", async () => {
    const [first, second] = await twoSessions("written");
    const running = rejection(execute(second, `INSERT INTO keyed VALUES (-2, 'written'); ${ENDLESS}`));
    const written = "SELECT v FROM keyed WHERE id = -2";
    // oxlint-disable-next-line no-await-in-loop -- it looks again until the first of the two has ended.
    while ((await rowsOf(first, written)).length === 0) await Bun.sleep(1);
    await failureOf(first, TOO_MUCH);

    expect(refusalOf(await running).message).toEndWith(LOOK_FIRST);
    expect(await rowsOf(second, written)).toEqual([{ v: "written" }]);
  });

  test("a write whose rows are still being read is told so too, since it is done", async () => {
    const [first, second] = await twoSessions("returning");
    await query(second.provider, second.handle, "CREATE TABLE log (i INTEGER)");
    const [result] = (await execute(second, "INSERT INTO log SELECT i FROM range(50000) r(i) RETURNING i")).results;
    await result!.next(PAGE);
    await failureOf(first, TOO_MUCH);

    expect(refusalOf(await rejection(result!.close())).message).toEndWith(LOOK_FIRST);
    expect(await rowsOf(second, "SELECT count(*)::INTEGER AS n FROM log")).toEqual([{ n: 50_000 }]);
  });

  test("the scope whose transaction is gone is told before it sends on, whoever else uses the session", async () => {
    const [first, second] = await twoSessions("scope");
    await execute(second, "BEGIN; INSERT INTO keyed VALUES (1, 'gone')", "script");
    const waiting = rejection(execute(second, "SELECT 1", "waiting"));
    await failureOf(first, TOO_MUCH);
    expect(refusalOf(await waiting).message).toStartWith(OPEN_AGAIN);
    expect(await endOf(second, "waiting")).toBe("none");
    await execute(second, "INSERT INTO keyed VALUES (2, 'another')", "another");

    const told = refusalOf(await rejection(execute(second, "INSERT INTO keyed VALUES (3, 'not run')", "script")));

    expect(told.message).toStartWith(OPEN_AGAIN);
    expect(await endOf(second, "script")).toBe("none");
    expect(await rowsOf(second, "SELECT v FROM keyed ORDER BY id")).toEqual([{ v: "kept" }, { v: "another" }]);
  });

  test("where that scope ends and sends nothing more, the next statement of anybody is told in its place", async () => {
    const [first, second] = await twoSessions("ended-scope");
    await execute(second, "BEGIN; INSERT INTO keyed VALUES (1, 'gone')", "script");
    await failureOf(first, TOO_MUCH);

    expect(await endOf(second, "script")).toBe("none");

    const told = refusalOf(await rejection(execute(second, "SELECT 1", "another")));
    expect(told.message).toStartWith(OPEN_AGAIN);
    expect(await rowsOf(second, "SELECT v FROM keyed")).toEqual([{ v: "kept" }]);
  });

  test("a session that sends again before every other one has let go waits for that, and is told once", async () => {
    const [first, second] = await twoSessions("waiting");
    const third = await session(path.join(root, "waiting.duckdb"), first.memory);
    // The third one's statement is not stopped in time, and fails by itself after the other two have let go.
    spyOn(DuckDBConnection.prototype, "interrupt").mockImplementation(() => {});
    const closes = spyOn(DuckDBConnection.prototype, "disconnectSync");
    const late = "SELECT count(CASE WHEN i = 299999999 THEN error('late') ELSE i END) FROM range(300000000) r(i)";
    const failing = Promise.all([failureOf(first, TOO_MUCH), failureOf(third, late)]);
    // oxlint-disable-next-line no-await-in-loop -- it waits until both connections of the first two are closed.
    while (closes.mock.calls.length < 4) await Bun.sleep(1);

    expect((await failureOf(second, "SELECT 1")).message).toStartWith(OPEN_AGAIN);
    expect(await rowsOf(second, "SELECT v FROM keyed")).toEqual([{ v: "kept" }]);

    const [told, lateTold] = await failing;
    expect(told.message).toStartWith("TransactionContext Error");
    expect(lateTold.message).toStartWith("Invalid Input Error: late\n\nDuckDB gave the database up. ");
  });

  test("two sessions that find it given up at the same time are each told once", async () => {
    const [first, second] = await twoSessions("both");
    await giveUp(first);

    const told = await Promise.all([failureOf(first, "SELECT 1"), failureOf(second, "SELECT 1")]);

    for (const { message } of told) expect(message).toStartWith(OPEN_AGAIN);
    expect(await Promise.all([rowsOf(first, "SELECT 1 AS a"), rowsOf(second, "SELECT 1 AS a")])).toEqual([
      [{ a: 1 }],
      [{ a: 1 }],
    ]);
  });

  test("a reading of the catalog that finds it given up fails for that, and the next statement is told as well", async () => {
    const [first] = await twoSessions("own-reading");
    await giveUp(first);

    const reading = refusalOf(await rejection(first.provider.objects!.tree!(first.handle, CONTAINERS, callContext())));

    expect(reading.message).toStartWith(OPEN_AGAIN);
    expect((await failureOf(first, "SELECT 1")).message).toStartWith(OPEN_AGAIN);
    expect(await rowsOf(first, "SELECT 1 AS a")).toEqual([{ a: 1 }]);
  });

  test("a file that is another one by then is refused as at the first open, and the right one is opened after that", async () => {
    const [first] = await twoSessions("replaced");
    const file = path.join(root, "replaced.duckdb");
    await failureOf(first, TOO_MUCH);
    renameSync(file, `${file}.aside`);
    writeFileSync(file, "SQLite format 3\0 and the rest of another file");
    expect((await failureOf(first, "SELECT 1")).message).toContain("SQLite");

    // One that DuckDB begins to open. The second statement has it opened as the first one's failure is looked into.
    writeFileSync(file, `12345678DUCK${"no header of a database ".repeat(1_000)}`);
    for (const { message } of await Promise.all([failureOf(first, "SELECT 1"), failureOf(first, "SELECT 2")])) {
      expect(message).toStartWith("Failed to open DuckDB database");
      expect(message).not.toContain("gave the database up");
    }

    renameSync(`${file}.aside`, file);
    expect(await rowsOf(first, "SELECT v FROM keyed")).toEqual([{ v: "kept" }]);
  });

  test("a statement that finds the database given up is told so in place of what another session's failed with", async () => {
    const [first] = await twoSessions("found");
    await giveUp(first);

    const told = await failureOf(first, "INSERT INTO keyed VALUES (1, 'not run')");

    expect(told.kind).toBe("connection");
    expect(told.message).toStartWith(OPEN_AGAIN);
    expect(told.message).toEndWith(SEND_AGAIN);
    expect(await rowsOf(first, "SELECT v FROM keyed")).toEqual([{ v: "kept" }]);
  });

  test("an in-memory database is empty when it is open again, and the failure says so", async () => {
    const only = await session(":memory:", new SharedMemory(32 * 2 ** 20));
    await query(only.provider, only.handle, "CREATE TABLE keyed (id BIGINT PRIMARY KEY, v VARCHAR)");

    const failure = await failureOf(only, TOO_MUCH);

    expect(failure.message).toEndWith(
      "DuckDB gave the database up. It is open again and empty: all that it held is gone.",
    );
    expect(await rowsOf(only, "SELECT count(*)::INTEGER AS tables FROM duckdb_tables()")).toEqual([{ tables: 0 }]);
  });
});
