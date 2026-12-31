/**
 * An editor's statements on a read-only Presto connection: the ones refused with nothing sent, and the ones that run,
 * each in a read-only transaction of its own that ends on every way out, after its statement did.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ROW_MAX_PARTS, ROW_QUEUE_ROWS, staysTextWarning } from "@libredb/provider-sdk/calls";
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
const UNCONFIRMED = {
  message: "The server has not confirmed the end of the read-only transaction. It ends one that stays idle by itself.",
};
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
    expect(page.sourceEnd).toEqual({});
    await settled();
    const stop = presto.requests.indexOf(`DELETE ${READ}`);
    expect(stop).toBeGreaterThan(0);
    expect(presto.requests.indexOf(`POST ${END}`)).toBeGreaterThan(stop);
  });

  test("that shows a list of very many items as its text says so with its page", async () => {
    const items = JSON.stringify(Array.from({ length: ROW_MAX_PARTS + 1 }, () => "item"));
    const columns = { n: type("bigint"), items: type("array", type("varchar")) };
    presto.scripts.set(READ, { columns, pages: [[[1, items]]] });
    const { execute } = await openSession();
    const page = await pageOf(await execute(READ));
    expect(page.rows[0]?.[1] === items).toBe(true);
    expect(page.sourceEnd).toEqual({ rowCount: 1, warnings: [staysTextWarning(["items"])] });
  });

  test("whose rollback fails after its last row keeps its rows, and says so once", async () => {
    presto.scripts.set(READ, large(2));
    presto.scripts.set(END, failure("Unknown transaction", "UNKNOWN_TRANSACTION"));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect(answer.warnings).toEqual([]);
    const page = await pageOf(answer, 3 * ROW_QUEUE_ROWS);
    expect(page.rows).toHaveLength(2 * ROW_QUEUE_ROWS);
    expect(page.sourceEnd).toEqual({ rowCount: 2 * ROW_QUEUE_ROWS, warnings: [UNCONFIRMED] });
  });

  test("whose rollback fails at the close says so with its page", async () => {
    presto.scripts.set(READ, large(3));
    presto.scripts.set(END, failure("Unknown transaction", "UNKNOWN_TRANSACTION"));
    const { execute } = await openSession();
    const page = await pageOf(await execute(READ), 10);
    expect(page.rows).toHaveLength(10);
    expect(page.sourceEnd).toEqual({ warnings: [UNCONFIRMED] });
  });

  test("whose rollback is not answered at the close says so with its page", async () => {
    presto.scripts.set(READ, large(3));
    hold(`POST ${END}`);
    const { execute } = await openSession();
    const page = await pageOf(await execute(READ), 10);
    expect(page.rows).toHaveLength(10);
    expect(page.sourceEnd).toEqual({ warnings: [UNCONFIRMED] });
  }, 15_000);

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

  test("of the rollback after the last row takes no row away, and is a warning", async () => {
    presto.scripts.set(READ, rowsOf(["a"], ["x"]));
    presto.scripts.set(END, failure("the rollback's"));
    const { execute } = await openSession();
    const answer = await execute(READ);
    expect(answer.warnings).toEqual([UNCONFIRMED]);
    expect((await pageOf(answer)).rows).toEqual([["x"]]);
  });

  test("of the begin sends no statement", async () => {
    presto.scripts.set(BEGIN, failure("no transactions here", "NOT_SUPPORTED"));
    const { execute } = await openSession();
    expect((await refusalOf(execute(READ))).message).toBe("no transactions here");
    expect(presto.taken()).toEqual([BEGIN]);
  });
});

describe("a cancel", () => {
  test("of a statement the cluster runs ends it, then its transaction", async () => {
    presto.scripts.set(READ, { columns: { a: type("varchar") }, pages: [[["x"]], [["y"]]] });
    const release = hold(`GET ${READ}#2`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`GET ${READ}#2`);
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

  test("before the cluster took the statement up waits for that, since it ends none that it does not know", async () => {
    const release = hold(`GET ${READ}#1`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`GET ${READ}#1`);
    const cancelled = cancel("run-1");
    await sleep(50);
    expect(presto.requests).not.toContain(`DELETE ${READ}`);
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(presto.requests.indexOf(`DELETE ${READ}`)).toBeLessThan(presto.requests.indexOf(`POST ${END}`));
  });

  test("of a large answer whose rows wait ends it and its transaction, whoever reads on", async () => {
    presto.scripts.set(READ, large(3));
    const { execute, cancel } = await openSession();
    const answer = await execute(READ, "run-1");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect(presto.requests).toContain(`DELETE ${READ}`);
    await settled();
    expect((await refusalOf(pageOf(answer, 3 * ROW_QUEUE_ROWS))).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("waits once for a submission that is not answered, says that it ended nothing, and leaves the end to the read", async () => {
    const release = hold(`POST ${READ}`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`POST ${READ}`);
    const started = performance.now();
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(performance.now() - started).toBeWithin(4500, 7000);
    expect(presto.requests).not.toContain(`POST ${END}`);
    release();
    expect((await run).kind).toBe("cancelled");
    await settled();
    expect(presto.requests.indexOf(`DELETE ${READ}`)).toBeGreaterThan(0);
    expect(presto.requests.indexOf(`DELETE ${READ}`)).toBeLessThan(presto.requests.indexOf(`POST ${END}`));
  }, 15_000);

  test("that the server refuses says that it ended nothing", async () => {
    presto.scripts.set(READ, large(3));
    presto.refusesCancels = true;
    const { execute, cancel } = await openSession();
    const answer = await execute(READ, "run-1");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    await answer.results[0]!.close();
  });

  test("gives up a transaction whose begin is not answered, and says that no statement was sent", async () => {
    const release = hold(`POST ${BEGIN}`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(READ, "run-1"));
    await presto.came(`POST ${BEGIN}`);
    const started = performance.now();
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(performance.now() - started).toBeWithin(4500, 7000);
    release();
    expect(presto.taken()).toEqual([BEGIN]);
  }, 15_000);

  test("is sent while two rollbacks are not answered", async () => {
    const release = hold(`POST ${END}`);
    presto.scripts.set(READ, large(3));
    const { execute, cancel } = await openSession();
    await execute(READ, "run-1");
    const others = ["SELECT a", "SELECT b"].map((statement) => execute(statement));
    await presto.came("GET SELECT a#1");
    await presto.came("GET SELECT b#1");
    await presto.came(`POST ${END}`);
    const cancelled = cancel("run-1");
    await presto.came(`DELETE ${READ}`);
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    await Promise.all(others);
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

  test.each(["alone", "and then by a cancel"])(
    "by the call's own signal %s, before the cluster took the statement up, ends it before its transaction",
    async (order) => {
      const release = hold(`GET ${READ}#1`);
      const { execute, cancel } = await openSession();
      const stop = new AbortController();
      const run = refusalOf(execute(READ, "run-1", callContext(stop.signal)));
      await presto.came(`GET ${READ}#1`);
      stop.abort();
      const cancelled = order === "alone" ? undefined : cancel("run-1");
      await presto.came(`DELETE ${READ}`);
      expect(presto.ended).toEqual([]);
      release();
      expect((await run).kind).toBe("cancelled");
      expect(await cancelled).toEqual(cancelled && { cancelled: true });
      await settled();
      expect(presto.ended).toEqual([READ]);
      expect(presto.requests.lastIndexOf(`DELETE ${READ}`)).toBeLessThan(presto.requests.indexOf(`POST ${END}`));
    },
  );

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

test("the close of the session waits once for a server that answers nothing any more", async () => {
  presto.scripts.set(READ, large(3));
  const { execute, close } = await openSession();
  await execute(READ);
  hold(`DELETE ${READ}`);
  hold(`POST ${END}`);
  const started = performance.now();
  await close();
  expect(performance.now() - started).toBeWithin(4500, 7000);
}, 15_000);

test("the close of the session waits for the rollback of a read under way, and for no confirmation of it", async () => {
  presto.scripts.set(END, failure("Unknown transaction", "UNKNOWN_TRANSACTION"));
  presto.scripts.set("SELECT b", large(3));
  const { execute, close } = await openSession();
  const release = hold("GET SELECT a#1");
  const run = refusalOf(execute("SELECT a"));
  await execute("SELECT b");
  await presto.came("GET SELECT a#1");
  let isClosed = false;
  const closed = close().then(() => (isClosed = true));
  await presto.came("DELETE SELECT b");
  await sleep(50);
  expect(isClosed).toBe(false);
  release();
  await closed;
  expect((await run).kind).toBe("cancelled");
  expect(presto.submissions.filter(({ statement }) => statement === END)).toHaveLength(2);
});
