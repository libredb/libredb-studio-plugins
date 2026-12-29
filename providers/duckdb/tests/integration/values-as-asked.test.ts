/**
 * The values of a large result are made as Studio takes its rows, and a row of very many items shows them as text
 * (src/run.ts), on the real engine. What a cell's value and its text are is held in tests/integration/cells.test.ts.
 */
import { DuckDBBlobVector, DuckDBDataChunk, DuckDBIntegerVector } from "@duckdb/node-api";
import {
  type BatchLimit,
  encodedRowBytes,
  type ExecuteAnswer,
  PAGE_MAX_BYTES,
  type ResultSource,
  ROW_MAX_PARTS,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENT_STATEMENTS, callContext, opened, query } from "../helpers/served";

type Session = Awaited<ReturnType<typeof opened>>;

const ANY: BatchLimit = { maxRows: 100_000, maxBytes: 2 ** 20, measure: encodedRowBytes };

/** More items than are read into one part, and few enough to be values. */
const LARGE = 50_000;
const numbers = (length: number) => Array.from({ length }, (_, i) => i);
const listOf = (length: number | string) => `[x::INTEGER FOR x IN range(${length})]`;

let served: Session;
/** Each INTEGER that was made a value of. */
let made: Mock<DuckDBIntegerVector["getItem"]>;

beforeEach(async () => {
  served = await opened(":memory:");
  made = spyOn(DuckDBIntegerVector.prototype, "getItem");
});

afterEach(async () => {
  made.mockRestore();
  await served.provider.close(served.handle, callContext());
});

function execute(statement: string, { provider, handle } = served): Promise<ExecuteAnswer> {
  return provider.console.execute(handle, { statement, page: { unlimited: true } }, callContext());
}

const resultOf = async (statement: string, session = served): Promise<ResultSource> =>
  (await execute(statement, session)).results[0]!;

/** The batches of `result` to its end, and what its close says. */
async function readWhole(result: ResultSource) {
  const batches: (readonly (readonly unknown[])[])[] = [];
  for (let done = false; !done;) {
    const batch = await result.next(ANY);
    batches.push(batch.rows);
    done = batch.done;
  }
  return { batches, rows: batches.flat(), end: await result.close() };
}

/** `use` with that many of the agent's sessions on one file, each as another person's connection has its own. */
async function withAgents(count: number, use: (agents: readonly Session[]) => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "duckdb-agent-values-"));
  const file = path.join(root, "f.duckdb");
  const editor = await opened(file);
  await query(editor.provider, editor.handle, "CREATE TABLE t (i INTEGER)");
  await editor.provider.close(editor.handle, callContext());
  const agents = await Promise.all(Array.from({ length: count }, () => opened(file, { policy: AGENT_STATEMENTS })));
  try {
    await use(agents);
  } finally {
    for (const { provider, handle } of agents) await provider.close(handle, callContext());
    rmSync(root, { recursive: true, force: true });
  }
}

const readOnly = (statement: string, { provider, handle }: Session): Promise<ExecuteAnswer> =>
  provider.console.execute(
    handle,
    { statement, page: { unlimited: true }, readOnly: { budget: { maxRows: 10, maxBytes: 2 ** 22 } } },
    callContext(),
  );

describe("a row of very many items", () => {
  test("has values up to the bound, and one past it the text of them, which the result says", async () => {
    for (const [items, isText] of [
      [ROW_MAX_PARTS, false],
      [ROW_MAX_PARTS + 1, true],
    ] as const) {
      const { rows, end } = await readWhole(await resultOf(`SELECT ${listOf(items)} AS v`));

      const list = numbers(items);
      expect(rows).toHaveLength(1);
      expect(Bun.deepEquals(rows[0], [isText ? JSON.stringify(list) : list])).toBe(true);
      expect(end).toEqual(isText ? { warnings: [staysTextWarning(["v"])] } : {});
    }
  });

  test("counts the items of all its columns together", async () => {
    const half = ROW_MAX_PARTS / 2;
    const { rows, end } = await readWhole(await resultOf(`SELECT ${listOf(half)} AS v, ${listOf(half + 1)} AS w`));

    expect(rows[0]!.map((cell) => typeof cell)).toEqual(["string", "string"]);
    expect(end).toEqual({ warnings: [staysTextWarning(["v", "w"])] });
  });

  test("between two small ones shows every list and document as text, and the rows beside it their values", async () => {
    const { rows, end } = await readWhole(
      await resultOf(
        `SELECT i::INTEGER AS i, ${listOf(`CASE WHEN i = 1 THEN ${ROW_MAX_PARTS + 1} ELSE 2 END`)} AS v, {'a': i::INTEGER} AS v,
           NULL::INTEGER[] AS n, 'text' AS t, 5::VARIANT AS s FROM range(3) r(i)`,
      ),
    );

    expect(rows[0]).toEqual([0, [0, 1], { a: 0 }, null, "text", 5]);
    expect(rows[1]!.with(1, "")).toEqual([1, "", '{"a":1}', null, "text", 5]);
    expect(rows[1]![1]).toBe(JSON.stringify(numbers(ROW_MAX_PARTS + 1)));
    expect(rows[2]).toEqual([2, [0, 1], { a: 2 }, null, "text", 5]);
    // The columns that hold such a text, under the names the grid shows.
    expect(end).toEqual({ warnings: [staysTextWarning(["v", "v (2)"])] });
  });

  test("that is too long for a page is refused as such, and written no further than that", async () => {
    const long = `[repeat('x', 150) FOR x IN range(${ROW_MAX_PARTS + 1})]`;
    const { rows } = await readWhole(await resultOf(`SELECT ${long} AS v, ${long} AS w`));

    expect(encodedRowBytes(rows[0]!)).toBeGreaterThan(PAGE_MAX_BYTES);
    expect((rows[0]![0] as string).length).toBeLessThan(PAGE_MAX_BYTES + 1_000);
    expect(rows[0]![1]).toBe("");
  });

  test("is said only where it was read", async () => {
    const result = await resultOf(`SELECT i, ${listOf(`i * ${ROW_MAX_PARTS + 1}`)} AS v FROM range(2) r(i)`);
    expect((await result.next(ANY)).rows).toEqual([["0", []]]);

    expect(await result.close()).toEqual({});
  });

  test("is said beside the count of a statement that runs to its end", async () => {
    const { end } = await readWhole(
      await resultOf(`SELECT ${listOf(ROW_MAX_PARTS + 1)} AS v; CREATE TABLE t (i INTEGER)`),
    );

    expect(end).toEqual({ rowCount: 1, warnings: [staysTextWarning(["v"])] });
  });

  test("of the agent's read is said with the answer", async () => {
    await withAgents(1, async ([agent]) => {
      const answer = await readOnly(`SELECT ${listOf(ROW_MAX_PARTS + 1)} AS v`, agent!);

      expect(answer.warnings).toEqual([staysTextWarning(["v"])]);
      expect((await answer.results[0]!.next(ANY)).rows).toEqual([[JSON.stringify(numbers(ROW_MAX_PARTS + 1))]]);
    });
  });
});

describe("the values of a large row", () => {
  test("are made when it is asked for, where it stands first as well", async () => {
    const result = await resultOf(`SELECT ${listOf(LARGE)} AS v`);
    expect(made).not.toHaveBeenCalled();

    // The first pull answers the row, and no empty part before it.
    const batch = await result.next(ANY);

    expect(batch.rows).toEqual([[numbers(LARGE)]]);
    expect(made).toHaveBeenCalledTimes(LARGE);
    await result.close();
  });

  test("are made when it is asked for, where they are a VARIANT of too many items", async () => {
    const decoded = spyOn(DuckDBBlobVector.prototype, "getItemBytes");
    try {
      const result = await resultOf(`SELECT ${listOf(ROW_MAX_PARTS + 1)}::VARIANT AS v`);
      expect(decoded).not.toHaveBeenCalled();

      expect((await result.next(ANY)).rows).toEqual([[JSON.stringify(numbers(ROW_MAX_PARTS + 1))]]);
      expect(await result.close()).toEqual({ warnings: [staysTextWarning(["v"])] });
    } finally {
      decoded.mockRestore();
    }
  });

  test("wait as DuckDB made them, without the copy that a vector is", async () => {
    const vectors = spyOn(DuckDBDataChunk.prototype, "getColumnVector");
    try {
      const result = await resultOf(`SELECT ${listOf(LARGE)} AS v`);
      expect(new Set(vectors.mock.results.map(({ value }) => value)).size).toBe(1);

      await result.next(ANY);

      expect(new Set(vectors.mock.results.map(({ value }) => value)).size).toBe(2);
      await result.close();
    } finally {
      vectors.mockRestore();
    }
  });

  test("are made after the rows before it were taken, and alone", async () => {
    const length = `CASE WHEN i % 2 = 1 THEN ${LARGE} ELSE 1 END`;
    const result = await resultOf(`SELECT ${listOf(length)} AS v FROM range(5) r(i)`);
    expect(made).toHaveBeenCalledTimes(1);

    const { batches } = await readWhole(result);

    expect(batches.map((rows) => rows.map((row) => (row[0] as unknown[]).length))).toEqual([
      [1],
      [LARGE],
      [1],
      [LARGE],
      [1],
    ]);
  });

  test("never stand beside those of another that is read at the same time", async () => {
    const sessions = await Promise.all(Array.from({ length: 5 }, () => opened(":memory:")));
    const sources: ResultSource[] = [];
    for (const session of sessions) sources.push(await resultOf(`SELECT ${listOf(LARGE)} AS v`, session));
    const steps: string[] = [];
    made.mockRestore();
    const { getItem } = DuckDBIntegerVector.prototype;
    made = spyOn(DuckDBIntegerVector.prototype, "getItem").mockImplementation(function (
      this: DuckDBIntegerVector,
      at: number,
    ) {
      if (at === 0) steps.push("made");
      return getItem.call(this, at);
    });

    await Promise.all(
      sources.map(async (source) => {
        await source.next(ANY);
        steps.push("taken");
      }),
    );

    expect(steps).toEqual(Array.from({ length: 5 }, () => ["made", "taken"]).flat());
    for (const session of sessions) await session.provider.close(session.handle, callContext());
  });

  test("are not made where the session was closed while it waited its turn", async () => {
    const result = await resultOf(`SELECT ${listOf(LARGE)} AS v`);
    const reading = result.next(ANY).then(
      () => "answered",
      () => "refused",
    );
    await Promise.resolve();
    await served.provider.close(served.handle, callContext());

    expect(await reading).toBe("refused");
    expect(made).not.toHaveBeenCalled();
    served = await opened(":memory:");
  });

  test("are not kept once it was answered", async () => {
    const answeredRows: WeakRef<object>[] = [];
    const held: ResultSource[] = [];
    const sessions = await Promise.all(Array.from({ length: 50 }, () => opened(":memory:")));
    const readOne = async (session: Session): Promise<void> => {
      const result = await resultOf(`SELECT [{'a': i::INTEGER}] AS v FROM range(5000) r(i)`, session);
      const { rows, done } = await result.next(ANY);
      expect(done).toBe(false);
      answeredRows.push(new WeakRef(rows[0]![0] as object));
      held.push(result);
    };
    for (const session of sessions) await readOne(session);
    made.mockClear();
    await Bun.sleep(0);
    Bun.gc(true);

    expect(answeredRows.filter((row) => row.deref() !== undefined).length).toBeLessThan(5);
    expect(held).toHaveLength(50);
    for (const session of sessions) await session.provider.close(session.handle, callContext());
  });

  test.each([
    [
      "a statement that runs to its end is closed",
      `SELECT ${listOf(LARGE)} AS v FROM range(3); SELECT 1`,
      { rowCount: 3 },
    ],
    ["they are another statement's of the text", `SELECT 1; SELECT ${listOf(ROW_MAX_PARTS + 1)} AS v`, undefined],
  ])("are not made of rows that nobody reads, where %s", async (_what, statement, end) => {
    const result = await resultOf(statement);

    expect(await result.close()).toEqual(end);

    // The one of `SELECT 1`, where that answers.
    expect(made.mock.calls.length).toBeLessThanOrEqual(1);
  });

  test("the rows that wait or were read are counted with the ones let go", async () => {
    const statement = "SELECT [i, i] AS v FROM range(9000) r(i); CREATE TABLE t (i INTEGER)";
    expect(await (await resultOf(statement)).close()).toEqual({ rowCount: 9_000 });

    const again = await resultOf(statement.replace(" t ", " u "));
    await again.next({ ...ANY, maxRows: 10 });
    expect(await again.close()).toEqual({ rowCount: 9_000 });
  });

  test("a part is as many rows as their documents and lists leave room for", async () => {
    const batchOf = async (value: string) => {
      const result = await resultOf(`SELECT ${value} AS v FROM range(20000) r(i)`);
      const { rows } = await result.next(ANY);
      await result.close();
      return rows.length;
    };
    // 256 KiB hold about 550 rows of a list with a document that has a number for its key, which takes the most.
    expect(await batchOf("[{'34': 1}]")).toBeWithin(400, 700);
    expect(await batchOf("[{'a': 1}]")).toBeWithin(1_200, 2_000);
    expect(await batchOf("[1]")).toBeWithin(3_000, 4_500);
    expect(await batchOf("['a']")).toBeWithin(2_300, 3_000);
    expect(await batchOf("['a']::VARIANT")).toBeWithin(2_100, 2_800);
    expect(await batchOf("[INTERVAL 1 DAY]")).toBeWithin(1_300, 2_000);
    expect(await batchOf("1")).toBe(10_000);
  });
});

describe("the agent's read", () => {
  test("makes the values of its answer in one step, once all its rows were read", async () => {
    await withAgents(5, async (agents) => {
      const steps: string[] = [];
      const { parse } = JSON;
      const parsed = spyOn(JSON, "parse").mockImplementation((text: string) => {
        if (text.startsWith('{"v":[0,1,2,')) steps.push("made");
        return parse(text);
      });
      try {
        await Promise.all(
          agents.map(async (agent) => {
            const answer = await readOnly(`SELECT ${listOf(LARGE)} AS v FROM range(2)`, agent);
            await answer.results[0]!.next(ANY);
            steps.push("taken");
          }),
        );
      } finally {
        parsed.mockRestore();
      }

      expect(steps).toEqual(Array.from({ length: 5 }, () => ["made", "made", "taken"]).flat());
    });
  });

  test("of eight people at once keeps no values of one while another's are made", async () => {
    // Together they do not fit the child, and would take their memory from this process.
    const { outputs } = await Bun.build({
      entrypoints: [`${import.meta.dir}/../helpers/agent-reads.ts`],
      target: "node",
      external: ["@duckdb/node-api", "*api.cjs"],
    });
    const root = mkdtempSync(path.join(tmpdir(), "duckdb-agent-reads-"));
    try {
      const child = Bun.spawn(
        ["node", "--max-old-space-size=96", "--input-type=module", "-", path.join(root, "f.duckdb")],
        { cwd: path.join(import.meta.dir, "..", ".."), stdin: outputs[0]!, stderr: "ignore", timeout: 20_000 },
      );
      expect(await new Response(child.stdout).json()).toEqual(Array.from({ length: 8 }, () => 660_005));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("answers the values that the editor shows", async () => {
    const statement = `SELECT 1::INTEGER AS a, 'two' AS a, NULL AS n, 9007199254740993 AS big, 1.50::DECIMAL(5, 2) AS d,
      'inf'::DOUBLE AS inf, 'nan'::DOUBLE AS nan, '-0'::DOUBLE AS zero, 'a\\xFF'::BLOB AS b, INTERVAL 1 DAY AS i,
      {'9': [1, NULL], '__proto__': {'x': '"\u011f'}} AS s, MAP {1: 'k'} AS m, [true, false]::VARIANT AS v`;
    const { rows } = await readWhole(await resultOf(statement));

    await withAgents(1, async ([agent]) => {
      const answer = await readOnly(statement, agent!);

      expect(answer.results[0]!.columns).toEqual((await resultOf(statement)).columns);
      expect(await readWhole(answer.results[0]!)).toMatchObject({ rows });
    });
  });
});
