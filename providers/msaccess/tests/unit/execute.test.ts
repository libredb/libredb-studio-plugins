/**
 * A run of the editor's text as Studio runs one: in parts, by pages, and stopped in each order a stop can come in while
 * the run waits for its turn, reads its first part or stands between two parts. What is left of it is counted by the
 * processes the system lists, not by what the package says.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, rmSync } from "node:fs";
import { changed, fixture } from "../helpers/fixtures";
import { descriptors, openedSince, readersLeft, until } from "../helpers/processes";
import { scriptedReader } from "../helpers/reader";
import {
  callContext,
  openContext,
  page,
  pull,
  readAll,
  refusalOf,
  resultOf,
  served,
  type Serving,
} from "../helpers/served";

const ORDERS = fixture("orders-2019.accdb");
const READ = '{"read": "Orders", "columns": ["Id"]}';
const upTo = (count: number) => Array.from({ length: count }, (_, at) => [at + 1]);

async function session(file = ORDERS, serving: Serving = {}) {
  const provider = await served(serving);
  const { handle } = await provider.open(openContext(file));
  const execute = (statement: string, bound = page(501), runId?: string, call = {}) =>
    provider.console.execute(
      handle,
      { statement, page: bound, ...(runId === undefined ? {} : { runId }) },
      callContext(call),
    );
  const cancel = async (runId: string) => (await provider.console.cancel!(handle, { runId }, callContext())).cancelled;
  return { execute, cancel, close: () => provider.close(handle, callContext()) };
}
type Session = Awaited<ReturnType<typeof session>>;

let own: Session;
beforeAll(async () => {
  own = await session();
});
afterAll(() => own.close());
afterEach(() => {
  expect(readersLeft()).toEqual([]);
});

describe("a read", () => {
  test("in parts holds every row, and states their number at its end", async () => {
    const answer = await own.execute(READ, { unlimited: true });
    expect(answer.pageApplied).toBe(false);
    expect(readersLeft()).toHaveLength(1);
    const { rows, rowCount, columns } = await readAll(answer);
    expect(columns).toEqual([{ name: "Id", type: "AutoNumber" }]);
    expect(rows).toEqual(upTo(600));
    expect(rowCount).toBe(600);
  });

  test("states a number of rows only where it saw the whole table", async () => {
    const stated = async (limit: number, offset: number) => {
      const answer = await own.execute(READ, page(limit, offset));
      expect(answer.pageApplied).toBe(true);
      const { rows, rowCount } = await readAll(answer);
      expect(rows).toEqual(upTo(600).slice(offset, offset + limit));
      return rowCount;
    };
    expect(await stated(601, 0)).toBe(600);
    for (const [limit, offset] of [
      [600, 0],
      [501, 0],
      [10, 0],
      [10, 595],
      [601, 1],
      [10, 600],
      [10, 900],
    ] as const) {
      expect(await stated(limit, offset)).toBeUndefined();
    }
  });

  test("that is closed before its end states none, and leaves no reader", async () => {
    const result = resultOf(await own.execute(READ, { unlimited: true }));
    expect((await pull(result, 10)).rows).toHaveLength(10);
    expect(await result.close()).toEqual({});
  });

  test("whose first part is all of it has let its reader go when it is answered", async () => {
    const answer = await own.execute('{"read": "Customers"}');
    expect(readersLeft()).toEqual([]);
    expect(await readAll(answer)).toMatchObject({
      rows: [
        [1, "Ada"],
        [2, "Çağrı"],
        [3, "O'Neil"],
      ],
      rowCount: 3,
      warnings: [],
    });
  });

  test("names what it leaves out, and is told of a cell it could not read", async () => {
    const answer = await own.execute('{"read": "Orders"}', page(5));
    expect((await readAll(answer)).warnings).toEqual([
      "Not read in this version: Total. Calculated columns, attachments and columns with several values in one cell are left out.",
    ]);
    // The first page of a long text holds what no page of a table does.
    const file = changed("orders-2019.accdb", "cell", (bytes) => {
      const at = bytes.indexOf(Buffer.from("x".repeat(1_500), "utf16le"));
      return bytes.fill(0xff, at - (at % 4096), at - (at % 4096) + 4096);
    });
    const damaged = await session(file);
    const note = '"columns": ["Id", "Note"]';
    const early = await damaged.execute(`{"read": "Orders", ${note}}`, page(10));
    expect(early.warnings).toEqual([{ message: "1 cell could not be read. #Error stands in place of a value." }]);
    expect((await readAll(early)).rows[5]).toEqual([6, "#Error"]);
    const passed = await damaged.execute(`{"count": "Orders", "where": {"Note": {"contains": "note"}}}`);
    expect(await readAll(passed)).toMatchObject({
      rows: [[593]],
      warnings: ["1 cell of the conditions could not be read. Their rows are left out."],
    });
    await damaged.close();
  });

  test("whose later part has such a cell says so at its end", async () => {
    const part = (rows: unknown, more: object) =>
      JSON.stringify({ rows, done: false, whole: false, unread: 0, unmatched: 0, ...more });
    const program = scriptedReader(`asked(({ op }) => {
  if (op === "open") say({ tables: 1, linked: 0 });
  if (op === "read") say({ columns: [{ name: "a" }], leftOut: ["b\\u202ec"], ...${part([[1]], {})} });
  if (op === "next") say(${part([["#Error"]], { done: true, whole: true, unread: 1_200, unmatched: 2 })});
});`);
    const scripted = await session(ORDERS, { program });
    const answer = await scripted.execute(READ);
    expect(answer.warnings?.[0]?.message).toContain("Not read in this version: b\\u202ec.");
    const { rowCount, warnings } = await readAll(answer);
    expect(rowCount).toBe(2);
    expect(warnings.slice(1)).toEqual([
      "1,200 cells could not be read. #Error stands in place of a value.",
      "2 cells of the conditions could not be read. Their rows are left out.",
    ]);
    await scripted.close();
  });
});

test("a count is of the rows that are there, or that meet its conditions, whatever number the definition holds", async () => {
  const stale = await session(fixture("calculated.accdb"));
  expect((await readAll(await stale.execute('{"count": "Table1"}'))).rows).toEqual([[4]]);
  expect((await readAll(await stale.execute('{"read": "Table1"}'))).rowCount).toBe(4);
  await stale.close();
  const counted = async (text: string) => (await readAll(await own.execute(text))).rows;
  expect(await counted('{"count": "Orders"}')).toEqual([[600]]);
  expect(await counted('{"count": "Orders", "where": {"Paid": true, "Customer": 1}}')).toEqual([[100]]);
});

test("a refused text starts no reader, and leaves the name of its run free", async () => {
  for (let time = 0; time < 2; time += 1) {
    expect(await refusalOf(own.execute("SELECT 1", page(5), "run"))).toMatchObject({
      kind: "refused-before-send",
      outcome: "not-sent",
    });
    expect(await refusalOf(own.execute('{"read": "None"}', page(5), "run"))).toMatchObject({ kind: "query" });
  }
  await readAll(await own.execute(READ, page(5), "run"));
});

test("a file that was replaced is read as it is then", async () => {
  const file = changed("orders-2019.accdb", "replaced", (bytes) => bytes);
  const replaced = await session(file);
  expect((await readAll(await replaced.execute('{"count": "Orders"}'))).rows).toEqual([[600]]);
  copyFileSync(fixture("access-97-moved.mdb"), file);
  expect((await readAll(await replaced.execute('{"count": "Table1"}'))).rows).toEqual([[7]]);
  rmSync(file);
  expect((await refusalOf(replaced.execute('{"count": "Table1"}'))).message).toContain("no file at this path");
  await replaced.close();
});

describe("a stop", () => {
  /** The orders a stop comes in: each answers what the cancel said, where there was one. */
  const ORDERS_OF_STOPS: Readonly<
    Record<string, (stop: { cancel(): Promise<boolean>; abort(): void }) => Promise<boolean | undefined>>
  > = {
    "a cancel alone": ({ cancel }) => cancel(),
    "an abort, then a cancel": ({ cancel, abort }) => {
      abort();
      return cancel();
    },
    "a cancel, then an abort": ({ cancel, abort }) => {
      const told = cancel();
      abort();
      return told;
    },
    "an abort alone": async ({ abort }) => {
      abort();
      return undefined;
    },
  };
  /** Answers the open, and nothing after it. */
  const SILENT = 'asked(({ op }) => { if (op === "open") say({ tables: 1, linked: 0 }); else for (;;); });';

  let slow: Session;
  let before: ReadonlySet<string> = new Set();
  beforeAll(async () => {
    slow = await session(ORDERS, { program: scriptedReader(SILENT) });
  });
  afterAll(() => slow.close());
  beforeEach(() => {
    before = descriptors();
  });
  afterEach(async () => {
    expect(readersLeft()).toEqual([]);
    await until(() => openedSince(before).length === 0);
  });

  describe.each(Object.entries(ORDERS_OF_STOPS))("by %s", (_, stopping) => {
    const stopOf = ({ cancel }: Session, controller: AbortController) => ({
      cancel: () => cancel("run"),
      abort: () => controller.abort(),
    });
    const CANCELLED = { kind: "cancelled", message: "The read was cancelled." };

    test("ends a run in its first part", async () => {
      const controller = new AbortController();
      const run = refusalOf(slow.execute(READ, page(501), "run", { signal: controller.signal }));
      await until(() => readersLeft().length === 1);
      const told = await stopping(stopOf(slow, controller));
      expect(await run).toEqual(CANCELLED);
      expect(readersLeft()).toEqual([]);
      expect(told ?? true).toBe(true);
      expect(await slow.cancel("run")).toBe(false);
    });

    test("ends a run between two parts", async () => {
      const controller = new AbortController();
      const answer = await own.execute(READ, { unlimited: true }, "run", { signal: controller.signal });
      const result = resultOf(answer);
      expect((await pull(result, 500)).rows).toHaveLength(500);
      expect(readersLeft()).toHaveLength(1);
      const told = await stopping(stopOf(own, controller));
      expect(await refusalOf(pull(result))).toEqual(CANCELLED);
      expect(readersLeft()).toEqual([]);
      expect(told ?? true).toBe(true);
      expect(await result.close()).toEqual({});
      expect(await own.cancel("run")).toBe(false);
    });

    test("ends a run that waits for its turn, which then starts no reader", async () => {
      const others = [1, 2].map(() => {
        const controller = new AbortController();
        return { controller, run: refusalOf(slow.execute(READ, page(501), undefined, { signal: controller.signal })) };
      });
      await until(() => readersLeft().length === 2);
      const running = readersLeft();
      const controller = new AbortController();
      const run = refusalOf(slow.execute(READ, page(501), "run", { signal: controller.signal }));
      const told = await stopping(stopOf(slow, controller));
      expect(await run).toEqual(CANCELLED);
      expect(told ?? true).toBe(true);
      expect(readersLeft()).toEqual(running);
      for (const other of others) other.controller.abort();
      for (const other of others) expect(await other.run).toEqual(CANCELLED);
    });
  });

  test("by the call's own deadline is a timeout", async () => {
    const run = slow.execute(READ, page(501), "run", { signal: AbortSignal.timeout(150) });
    expect(await refusalOf(run)).toMatchObject({ kind: "timeout" });
  });

  test("by the close of the session ends what runs and what waits", async () => {
    const closing = await session(ORDERS, { program: scriptedReader(SILENT) });
    const runs = [1, 2, 3].map(() => refusalOf(closing.execute(READ)));
    await until(() => readersLeft().length === 2);
    await closing.close();
    expect(readersLeft()).toEqual([]);
    for (const run of runs) expect(await run).toMatchObject({ kind: "cancelled" });
  });
});
