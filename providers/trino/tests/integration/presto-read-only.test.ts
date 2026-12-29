/**
 * An editor's statements on a read-only Presto connection: the ones refused with nothing sent, and the ones that run,
 * each in a read-only transaction of its own that ends on every way out, after its statement did.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ROW_QUEUE_ROWS } from "@libredb/provider-sdk/calls";
import {
  callContext,
  openSession as openOn,
  type OpenOptions,
  pageOf,
  type PrestoCoordinator,
  prestoCoordinator,
  refusalOf,
  rowsOf,
  type Script,
  type,
} from "../helpers/presto-coordinator";

const BEGIN = "START TRANSACTION READ ONLY";
const END = "ROLLBACK";
const READ = "SELECT n FROM numbers";
const REASON = "This connection is read-only: turn off Read-only in its settings to write.";

let presto: PrestoCoordinator;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  presto = await prestoCoordinator();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- a hold is let go before the session closes.
    await cleanup();
  }
  await presto.close();
});

async function openSession(options: OpenOptions = {}) {
  const session = await openOn(presto, { policy: { refuseWrites: true }, ...options });
  cleanups.push(session.close);
  return session;
}

/** Holds the answer to `request` until the test lets go of it. */
function hold(request: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  presto.holds.set(request, promise);
  cleanups.push(resolve);
  return resolve;
}

/** `pages` pages of more rows than an answer that is given whole. */
function large(pages: number, after: Partial<Script> = {}): Script {
  return {
    columns: { n: type("bigint") },
    pages: Array.from({ length: pages }, () => Array.from({ length: ROW_QUEUE_ROWS }, (_, n) => [n])),
    ...after,
  };
}

const failure = (message: string, errorName = "GENERIC_USER_ERROR") => ({
  error: { errorName, errorType: "USER_ERROR", message },
});

/** The transaction each statement was sent in, by the statement. */
const transactionsSent = (): [string, string | undefined][] =>
  presto.submissions.map(({ statement, headers }) => [statement, headers["x-presto-transaction-id"]]);

/** Every wait of a test for what the package does after its answer. */
async function settled(): Promise<void> {
  await presto.came(`GET ${END}#1`);
  expect([...presto.transactions]).toEqual([]);
}

describe("a statement that is not known to only read", () => {
  test.each([
    "INSERT INTO t VALUES 1",
    "/*+ SELECT */ DROP TABLE t",
    "EXPLAIN ANALYZE INSERT INTO t VALUES 1",
    "CALL system.runtime.kill_query('a', 'b')",
    "SELECT * FROM TABLE(f())",
    "SET SESSION a = 1",
    "COMMIT",
  ])("is refused with nothing sent: %s", async (statement) => {
    const { execute } = await openSession();
    expect(await refusalOf(execute(statement, "run-1"))).toMatchObject({
      kind: "refused-before-send",
      message: `Only a statement that begins with SELECT, WITH, TABLE, VALUES, SHOW, DESCRIBE or EXPLAIN and calls no table function runs here. ${REASON}`,
    });
    expect(presto.requests).toEqual([]);
  });

  test("names the operator's file where the connection comes from it", async () => {
    const { execute } = await openSession({ seedId: "seed-1" });
    expect((await refusalOf(execute("DROP TABLE t"))).message).toEndWith(
      "This connection is read-only (set in the operator's seed file).",
    );
  });

  test("runs outside a transaction where the connection is not read-only", async () => {
    const { execute } = await openSession({ policy: { refuseWrites: false } });
    await execute("INSERT INTO t VALUES 1");
    await execute(READ);
    expect(transactionsSent()).toEqual([
      ["INSERT INTO t VALUES 1", undefined],
      [READ, undefined],
    ]);
  });
});

describe("Terminate Query", () => {
  test("is refused with nothing sent", async () => {
    const { kill } = await openSession();
    expect(await refusalOf(kill("20261228_220707_00413_hgs2k"))).toMatchObject({
      kind: "refused-before-send",
      message: `Terminate Query does not run here. ${REASON}`,
    });
    expect(presto.requests).toEqual([]);
  });
});

describe("a statement that only reads", () => {
  test.each([
    READ,
    "EXPLAIN (TYPE DISTRIBUTED, FORMAT JSON) SELECT 1",
    "SHOW CREATE TABLE t",
    "SELECT * FROM t OFFSET 1 LIMIT 2",
  ])("runs in a transaction of its own that is rolled back: %s", async (statement) => {
    presto.scripts.set(statement, rowsOf(["a"], ["x"], ["y"]));
    const { execute } = await openSession();
    const answer = await execute(statement);
    expect(answer.results[0]?.rowCount).toBe(2);
    expect((await pageOf(answer)).rows).toEqual([["x"], ["y"]]);
    expect(transactionsSent()).toEqual([
      [BEGIN, "NONE"],
      [statement, "tx-1"],
      [END, "tx-1"],
    ]);
    await settled();
  });

  test("shares its transaction with no other statement", async () => {
    const { execute } = await openSession();
    const release = hold("POST SELECT a");
    const first = execute("SELECT a");
    await presto.came("POST SELECT a");
    await execute("SELECT b");
    release();
    await first;
    expect(Object.fromEntries(transactionsSent().filter(([statement]) => statement?.startsWith("SELECT")))).toEqual({
      "SELECT a": "tx-1",
      "SELECT b": "tx-2",
    });
    expect([...presto.transactions]).toEqual([]);
  });

  test("of the tree, a panel and a source needs none", async () => {
    const session = await openSession({ connection: { database: "memory" } });
    await session.tree({ action: "containers" });
    await session.panel({ panel: "storage" });
    expect(presto.submissions.length).toBeGreaterThan(0);
    expect(presto.taken()).not.toContain(BEGIN);
  });
});

describe("a large answer", () => {
  test("keeps its transaction until its last row", async () => {
    presto.scripts.set(READ, large(3));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect(answer.results[0]?.runsWhole).toBeUndefined();
    expect([...presto.transactions]).toEqual(["tx-1"]);

    const page = await pageOf(answer, 3 * ROW_QUEUE_ROWS + 1);

    expect(page.rows).toHaveLength(3 * ROW_QUEUE_ROWS);
    expect(page.sourceEnd).toEqual({ rowCount: 3 * ROW_QUEUE_ROWS });
    await settled();
    expect(presto.requests).not.toContain(`DELETE ${READ}`);
  });

  test("that is closed before its end is stopped first, then rolled back", async () => {
    presto.scripts.set(READ, large(3));
    const { execute } = await openSession();
    const page = await pageOf(await execute(READ), 10);
    expect(page.rows).toHaveLength(10);
    await settled();
    const stop = presto.requests.indexOf(`DELETE ${READ}`);
    expect(stop).toBeGreaterThan(0);
    expect(presto.requests.indexOf(`POST ${END}`)).toBeGreaterThan(stop);
  });

  test("whose rollback fails after its last row is a failure", async () => {
    presto.scripts.set(READ, large(2));
    presto.scripts.set(END, failure("Unknown transaction", "UNKNOWN_TRANSACTION"));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect(await refusalOf(pageOf(answer, 3 * ROW_QUEUE_ROWS))).toMatchObject({ message: "Unknown transaction" });
  });

  test("whose rollback fails at the close is a failure of the close", async () => {
    presto.scripts.set(READ, large(3));
    presto.scripts.set(END, failure("Unknown transaction", "UNKNOWN_TRANSACTION"));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect(await refusalOf(answer.results[0]!.close())).toMatchObject({ message: "Unknown transaction" });
  });

  test("that fails on its way is told by its own failure, and rolled back", async () => {
    presto.scripts.set(READ, large(2, failure("the disk is gone")));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect((await refusalOf(pageOf(answer, 3 * ROW_QUEUE_ROWS))).message).toContain("the disk is gone");
    await settled();
  });

  test("is stopped and rolled back by the close of the session", async () => {
    presto.scripts.set(READ, large(3));
    const { execute, close } = await openSession();
    await execute(READ);
    expect([...presto.transactions]).toEqual(["tx-1"]);
    await close();
    expect([...presto.transactions]).toEqual([]);
    expect(presto.requests.indexOf(`DELETE ${READ}`)).toBeLessThan(presto.requests.indexOf(`POST ${END}`));
  });
});

describe("a failure", () => {
  test("of the statement is told, and its transaction rolled back", async () => {
    presto.scripts.set(READ, failure("Cannot execute write in a read-only transaction", "READ_ONLY_VIOLATION"));
    const { execute } = await openSession();
    expect((await refusalOf(execute(READ))).message).toBe("Cannot execute write in a read-only transaction");
    await settled();
  });

  test("of the rollback after it is dropped", async () => {
    presto.scripts.set(READ, failure("the statement's own"));
    presto.scripts.set(END, failure("the rollback's"));
    const { execute } = await openSession();
    expect((await refusalOf(execute(READ))).message).toBe("the statement's own");
  });

  test("of the rollback after the last row is told", async () => {
    presto.scripts.set(END, failure("the rollback's"));
    const { execute } = await openSession();
    expect((await refusalOf(execute(READ))).message).toBe("the rollback's");
  });

  test("of the begin sends no statement", async () => {
    presto.scripts.set(BEGIN, failure("no transactions here", "NOT_SUPPORTED"));
    const { execute } = await openSession();
    expect((await refusalOf(execute(READ))).message).toBe("no transactions here");
    expect(presto.taken()).toEqual([BEGIN]);
  });
});

describe("a cancel", () => {
  test("of a statement the coordinator has named ends it, then its transaction", async () => {
    const release = hold(`GET ${READ}#1`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`GET ${READ}#1`);
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    release();
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("while the statement's id is on its way ends it once it came", async () => {
    const release = hold(`POST ${READ}`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`POST ${READ}`);
    const cancelled = cancel("run-1");
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(presto.requests.indexOf(`DELETE ${READ}`)).toBeLessThan(presto.requests.indexOf(`POST ${END}`));
  });

  test("while the transaction is on its way sends no statement, and ends the transaction once it began", async () => {
    const release = hold(`GET ${BEGIN}#1`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`GET ${BEGIN}#1`);
    const cancelled = cancel("run-1");
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(presto.taken()).toEqual([BEGIN, END]);
  });

  test("by the call's own signal ends the transaction that was on its way", async () => {
    const release = hold(`GET ${BEGIN}#1`);
    const { execute } = await openSession();
    const stop = new AbortController();
    const run = refusalOf(execute(READ, undefined, callContext(stop.signal)));
    await presto.came(`GET ${BEGIN}#1`);
    stop.abort();
    release();
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(presto.taken()).toEqual([BEGIN, END]);
  });

  test("by the call's deadline is told as one", async () => {
    const release = hold(`GET ${READ}#1`);
    const { execute } = await openSession();
    const run = refusalOf(execute(READ, undefined, callContext(AbortSignal.timeout(300))));
    await presto.came(`GET ${READ}#1`);
    expect((await run).kind).toBe("timeout");
    release();
    await settled();
  });

  test("of a run that only waits for its turn sends nothing, and touches no other run", async () => {
    const { execute, cancel, close } = await openSession();
    const waiting = Array.from({ length: 16 }, (_, at) => `SELECT held ${at}`);
    const releases = waiting.map((statement) => {
      presto.scripts.set(statement, large(2));
      return hold(`GET ${statement}#1`);
    });
    const runs = waiting.map((statement, at) => execute(statement, `held-${at}`));
    await Promise.all(waiting.map((statement) => presto.came(`GET ${statement}#1`)));
    const run = refusalOf(execute(READ, "run-1"));
    const before = presto.requests.length;

    expect(await cancel("run-1")).toEqual({ cancelled: true });

    expect((await run).kind).toBe("cancelled");
    expect(presto.requests.length).toBe(before);
    expect(presto.transactions.size).toBe(16);
    for (const release of releases) release();
    await Promise.all(runs);
    await close();
    expect([...presto.transactions]).toEqual([]);
    expect(presto.submissions.map(({ statement }) => statement)).not.toContain(READ);
  });
});

test("the close of the session ends what is on its way at every stage", async () => {
  const { execute, close } = await openSession();
  const releases = [hold("GET SELECT a#1"), hold("POST SELECT b")];
  const runs = ["SELECT a", "SELECT b"].map((statement) => refusalOf(execute(statement)));
  await Promise.all([presto.came("GET SELECT a#1"), presto.came("POST SELECT b")]);
  releases.push(hold(`GET ${BEGIN}#1`));
  runs.push(refusalOf(execute("SELECT c")));
  await presto.came(`POST ${BEGIN}`);
  const closed = close();
  for (const release of releases) release();
  await closed;
  expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect([...presto.transactions]).toEqual([]);
  expect(presto.submissions.map(({ statement }) => statement)).not.toContain("SELECT c");
});
