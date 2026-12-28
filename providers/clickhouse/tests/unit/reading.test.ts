/**
 * Which statements only read (`onlyReads`), and the rows of a run that is stopped, closed or failed while they are
 * still coming (`RunRows`), over an answer the test scripts, for the orders of events a server does not give on demand.
 * tests/integration/rows-as-asked.test.ts drives the same through the served record.
 */
import { describe, expect, test } from "bun:test";
import type { RowBatch } from "@libredb/provider-sdk/calls";
import { endStatement } from "../../src/cancel";
import { onlyReads, RunRows } from "../../src/reading";
import { type ClickHouseComingRows, ClickHouseTransportError } from "../../src/transport";

describe("onlyReads", () => {
  test.each([
    "SELECT 1",
    "select 1",
    "  \n\tSELECT 1",
    "-- a note\n/* and /* a nested */ one */ # and one\nSELECT 1",
    "((SELECT 1) UNION ALL (SELECT 2))",
    "( /* x */ ( WITH 1 AS a SELECT a))",
    "WITH 1 AS a SELECT a",
    "WITH 1 AS a FROM t SELECT a",
    "WITH x AS (SELECT 'INSERT' AS a) SELECT a /* INSERT */ FROM x -- INSERT",
    'WITH 1 AS inserted, 2 AS `insert`, 3 AS "insert" SELECT inserted',
    // A backslash escapes in each kind of quotes, so the word stays within them.
    "WITH 'it\\'s INSERT' AS a, 1 AS `b\\` INSERT`, 2 AS \"c\\\" INSERT\" SELECT a",
    "WITH [[['INSERT']]] AS a SELECT a",
    "WITH $x$'INSERT$x$ AS a SELECT a",
    "FROM t SELECT a",
    "SHOW TABLES",
    "DESCRIBE TABLE t",
    "DESC t",
    "EXISTS TABLE t",
    "\uFEFFSELECT 1",
    "\uFEFF -- a note\n(SELECT 1)",
  ])("%s", (statement) => {
    expect(onlyReads(statement)).toBe(true);
  });

  test.each([
    "INSERT INTO t SELECT 1",
    "WITH 1 AS a INSERT INTO t SELECT a",
    "-- a note\nwith x as (select 1 as a) insert into t select a from x",
    // An element of the list needs no alias, so the first one after it is not where the list ends.
    "WITH 2 INSERT INTO t WITH 1 AS a SELECT a",
    // The server takes these as quotes and the SDK's readers do not.
    "WITH \u2018'\u2019 AS a INSERT INTO t SELECT \u2018'\u2019",
    "WITH 1 AS \u201Ca'\u201D INSERT INTO t SELECT \u201Ca'\u201D",
    "WITH [\u2018]'\u2019] AS a INSERT INTO t SELECT [\u2018'\u2019]",
    "WITH $1$'$1$ AS a INSERT INTO t SELECT $1$'$1$",
    // A dollar sign may stand in a name too.
    "WITH 1 AS x$y$ INSERT INTO t SELECT x$y$",
    "WITH 1 AS insert SELECT insert",
    "WITH 1 AS a SELECT 'a",
    "-- SELECT\nOPTIMIZE TABLE t",
    "EXPLAIN SELECT 1",
    "CREATE TABLE t ON CLUSTER c AS SELECT 1",
    "SELECTED",
    "\uFEFFINSERT INTO t SELECT 1",
    // The server takes the mark at the start alone.
    " \uFEFFSELECT 1",
    "`SELECT`",
    "'SELECT'",
    "/* SELECT",
    "(",
    "",
  ])("not %s", (statement) => {
    expect(onlyReads(statement)).toBe(false);
  });
});

const ROW: RowBatch = { rows: [[1]], done: false };

/** An answer whose every step the test settles, and what was asked of it. */
function scripted() {
  const asked: string[] = [];
  const steps: PromiseWithResolvers<RowBatch>[] = [];
  const step = (name: string) => {
    asked.push(name);
    const next = Promise.withResolvers<RowBatch>();
    steps.push(next);
    return next.promise;
  };
  const coming = {
    count: 7,
    textPlaces: new Set<number>(),
    read: () => step("read"),
    skip: async () => {
      await step("skip");
    },
    leave: async () => {
      asked.push("leave");
    },
  } satisfies ClickHouseComingRows;
  const rowsOf = (readsOnly: boolean, first: RowBatch["rows"] = []) =>
    new RunRows(first, coming, {
      readsOnly,
      kill: async () => {
        asked.push("kill");
      },
      ended: () => {
        asked.push("ended");
      },
    });
  return { asked, steps, coming, rowsOf };
}

async function messageOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call did not fail");
}

describe("RunRows", () => {
  test("a stop during a read waits for it, and that read still answers its rows", async () => {
    const { asked, steps, rowsOf } = scripted();
    const rows = rowsOf(true);
    const reading = rows.read();
    rows.stop();
    rows.stop();
    expect(asked).toEqual(["read"]);

    steps[0]!.resolve(ROW);

    expect(await reading).toEqual(ROW);
    const next = messageOf(rows.read());
    await Promise.resolve();
    expect(asked).toEqual(["read", "skip"]);
    steps[1]!.reject(new Error("cancelled by the server"));
    expect(await next).toBe("cancelled by the server");
    expect(await rows.close()).toEqual({});
    expect(asked).toEqual(["read", "skip", "ended"]);
  });

  test("keeps none of the rows it answered while the next ones are not asked for", async () => {
    const answered: WeakRef<readonly unknown[]>[] = [];
    const runs: RunRows[] = [];
    const answerOne = async (): Promise<void> => {
      const { steps, rowsOf } = scripted();
      const rows = rowsOf(true);
      const reading = rows.read();
      // Taken out, so that the script keeps nothing of it.
      steps.pop()!.resolve({ rows: [[{}]], done: false });
      answered.push(new WeakRef((await reading).rows));
      runs.push(rows);
    };
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    for (let run = 0; run < 50; run += 1) await answerOne();
    await Bun.sleep(0);
    Bun.gc(true);

    // The collector may take a few of them for used, those the last calls worked on.
    expect(answered.filter((rows) => rows.deref() !== undefined).length).toBeLessThan(10);
    expect(runs).toHaveLength(50);
  });

  test("a run that ended before its KILL came is never answered as a complete result", async () => {
    const { steps, rowsOf } = scripted();
    const rows = rowsOf(true, [[0]]);
    rows.stop();
    await Promise.resolve();
    await Promise.resolve();

    steps[0]!.resolve(ROW);

    expect(await messageOf(rows.read())).toBe("The run was cancelled, so the rest of its rows was not read");
  });

  test("a stop after the last row, after a failure or during a close changes nothing", async () => {
    for (const settle of ["done", "failed", "closing"] as const) {
      const { asked, steps, rowsOf } = scripted();
      const rows = rowsOf(false);
      const running = settle === "closing" ? rows.close() : rows.read();
      if (settle === "closing") rows.stop();
      if (settle === "failed") steps[0]!.reject(new Error("failed"));
      else steps[0]!.resolve({ rows: [], done: true });
      const outcome = await running.catch((error: Error) => error.message);
      if (settle !== "closing") {
        rows.stop();
        expect(await rows.close()).toEqual(settle === "done" ? { rowCount: 7 } : {});
      } else expect(outcome).toEqual({ rowCount: 7 });
      expect(asked).toEqual(["read", "ended"]);
    }
  });

  test("a stop during a close that still reads leaves the reading to it", async () => {
    const { asked, steps, rowsOf } = scripted();
    const rows = rowsOf(false);
    const closing = rows.close();
    rows.stop();
    steps[0]!.resolve(ROW);
    await new Promise((resolve) => setImmediate(resolve));
    steps[1]!.resolve({ rows: [], done: true });

    expect(await closing).toEqual({ rowCount: 7 });
    expect(asked).toEqual(["read", "read", "ended"]);
  });

  test("the close of a read lets go of its answer first, so no KILL holds its socket", async () => {
    const { asked, rowsOf } = scripted();

    expect(await rowsOf(true, [[0]]).close()).toEqual({});

    expect(asked).toEqual(["leave", "kill", "ended"]);
  });

  test("of a statement that may have written, the close tells the failure a stopped run ended with", async () => {
    const { asked, steps, rowsOf } = scripted();
    const rows = rowsOf(false, [[0]]);
    rows.stop();
    const closing = messageOf(rows.close());
    await Promise.resolve();
    steps[0]!.reject(new Error("the mutation failed"));

    expect(await closing).toBe("the mutation failed");
    expect(asked).toEqual(["skip", "ended"]);
  });

  test("a stop during a read that fails tells the failure once, to that read", async () => {
    const { steps, rowsOf } = scripted();
    const rows = rowsOf(false);
    const reading = messageOf(rows.read());
    rows.stop();
    steps[0]!.reject(new Error("failed"));

    expect(await reading).toBe("failed");
    expect(await rows.close()).toEqual({});
  });
});

describe("endStatement", () => {
  test("a KILL the transport fails is no failure, and anything else it throws is", async () => {
    await endStatement(() => Promise.reject(new ClickHouseTransportError("refused", 497)), "q");

    expect(await messageOf(endStatement(() => Promise.reject(new TypeError("a defect")), "q"))).toBe("a defect");
  });
});
