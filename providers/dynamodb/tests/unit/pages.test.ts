/**
 * A result read page by page, over a table that pages as the API does: that a request is sent for a pull that needs it
 * and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { type PagedRequest, pagedRead } from "../../src/pages";
import { createPositions, type Positions } from "../../src/positions";
import { textsOf } from "../../src/rows";
import { createRuns, type Run } from "../../src/runs";
import { numbered, type PagedTable, pagedTable, type PagedTableOptions } from "../helpers/paged-table";

const SCAN: PagedRequest = { operation: "Scan", body: { TableName: "t" }, text: "scan" };
const SELECT: PagedRequest = { operation: "ExecuteStatement", body: { Statement: "SELECT" }, text: "SELECT" };

interface Reading {
  readonly table: PagedTable;
  readonly positions: Positions;
  readonly run: Run;
  read(limit?: number, offset?: number, request?: PagedRequest): Promise<ResultSource>;
}

function reading(items: Parameters<typeof pagedTable>[0], options: PagedTableOptions = {}): Reading {
  const run = createRuns().start(undefined);
  const table = pagedTable(items, { ...options, signal: run.signal });
  const positions = createPositions();
  return {
    table,
    positions,
    run,
    read: (limit, offset = 0, request = SCAN) =>
      pagedRead({
        send: table.send,
        positions,
        run,
        request,
        page: limit === undefined ? { unlimited: true } : { limit, offset },
      }),
  };
}

const pull = (source: ResultSource, maxRows = 10_000, maxBytes = 64 * 1_048_576) =>
  source.next({ maxRows, maxBytes, measure: (row) => encodedRowBytes(row.map((cell) => cell ?? null)) });

/** Every row's first cell to the end, with the columns the batches added. */
async function drain(source: ResultSource) {
  const rows: (readonly unknown[])[] = [];
  const names = source.columns.map(({ name }) => name);
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
    const batch = await pull(source);
    names.push(...(batch.newColumns ?? []).map(({ name }) => name));
    rows.push(...batch.rows);
    done = batch.done;
  }
  return { ids: rows.map(([id]) => id), names, rows, end: await source.close() };
}

const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, asks for the page's rows; the next only once those are taken", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    const source = await read(25);
    expect(table.requests.map(({ body }) => body)).toEqual([
      { TableName: "t", ReturnConsumedCapacity: "TOTAL", Limit: 25 },
    ]);
    expect((await pull(source, 4)).rows).toHaveLength(4);
    expect((await pull(source, 6)).rows).toHaveLength(6);
    expect(table.requests).toHaveLength(1);
    expect((await pull(source)).rows).toHaveLength(10);
    expect(table.requests[1]).toEqual({
      operation: "Scan",
      body: { TableName: "t", ReturnConsumedCapacity: "TOTAL", ExclusiveStartKey: { at: "10" } },
      continues: true,
    });
    await source.close();
    expect(table.requests).toHaveLength(2);
  });

  test("a page without items is followed at once, and the end of the table ends the result", async () => {
    const { table, read } = reading(numbered(50), {
      serverPage: 10,
      answers: ({ id }) => Number((id as { N: string }).N) >= 40,
    });
    const source = await read(5);
    expect(table.requests).toHaveLength(5);
    expect(await drain(source)).toMatchObject({ ids: upTo(40, 45) });
    const all = await reading(numbered(3), { answers: () => false }).read(5);
    expect(await drain(all)).toMatchObject({ ids: [], names: [], end: { rowCount: 0 } });
  });

  test("a PartiQL statement goes on by its token, with nothing else changed", async () => {
    const { table, read } = reading(numbered(4), { serverPage: 2 });
    expect((await drain(await read(10, 0, SELECT))).ids).toEqual(upTo(0, 4));
    expect(table.requests.map(({ body }) => body)).toEqual([
      { Statement: "SELECT", ReturnConsumedCapacity: "TOTAL", Limit: 10 },
      { Statement: "SELECT", ReturnConsumedCapacity: "TOTAL", NextToken: "2" },
    ]);
  });

  test("without a page the whole table is read, with no limit", async () => {
    const { table, read } = reading(numbered(2_500));
    const { ids, end } = await drain(await read());
    expect(ids).toEqual(upTo(0, 2_500));
    expect(end).toEqual({
      rowCount: 2_500,
      warnings: [{ message: "3 requests evaluated 2,500 items and answered 2,500." }],
    });
    expect(table.requests.every(({ body }) => !("Limit" in body))).toBe(true);
  });

  test("a batch converts at most 1,000 items, whatever the server's page holds", async () => {
    const { read } = reading(numbered(2_500), { serverPage: 5_000 });
    const source = await read();
    expect((await pull(source)).rows).toHaveLength(1_000);
    expect((await pull(source)).rows).toHaveLength(1_000);
    expect(await pull(source)).toMatchObject({ done: true });
  });
});

test("each item is made of its text once, with its own batch, however many the server's page holds", async () => {
  const parses = spyOn(JSON, "parse");
  try {
    const source = await reading(numbered(10_000), { serverPage: 10_000 }).read();
    expect(parses).not.toHaveBeenCalled();
    expect((await drain(source)).ids).toEqual(upTo(0, 10_000));
    expect(parses).toHaveBeenCalledTimes(10_000);
  } finally {
    parses.mockRestore();
  }
});

test("a batch is made of about 1 MiB of text, and of one item where that is larger", async () => {
  const text = (bytes: number) => ({ t: { S: "x".repeat(bytes) } });
  const items = [600_000, 400_000, 100_000, 2_000_000, 10, 10].map((bytes, at) => ({
    id: { N: String(at) },
    ...text(bytes),
  }));
  const source = await reading(items).read();
  const batches: unknown[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
    const batch = await pull(source);
    batches.push(batch.rows.map(([id]) => id));
    done = batch.done;
  }
  expect(batches).toEqual([[0, 1], [2], [3], [4, 5]]);
  await source.close();
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, and answered first by the next one", async () => {
    const { table, read } = reading(numbered(1_200));
    const first = await drain(await read(501));
    expect(first.ids).toEqual(upTo(0, 501));
    expect(first.end).toEqual({});
    const second = await read(501, 500);
    // The held row states the columns, so nothing was asked yet.
    expect(table.requests).toHaveLength(1);
    expect((await drain(second)).ids).toEqual(upTo(500, 1_001));
    expect(table.requests[1]?.body).toEqual({
      TableName: "t",
      ReturnConsumedCapacity: "TOTAL",
      ExclusiveStartKey: { at: "501" },
      Limit: 500,
    });
    const third = await drain(await read(501, 1_000));
    expect(third.ids).toEqual(upTo(1_000, 1_200));
    expect(third.end).toEqual({});
  });

  test("a page cut by its bytes goes on inside the server's page, from memory", async () => {
    const { table, read } = reading(numbered(30), { serverPage: 20 });
    const source = await read(100);
    await pull(source, 7);
    await source.close();
    const { ids } = await drain(await read(5, 7));
    expect(ids).toEqual(upTo(7, 12));
    expect(table.requests).toHaveLength(1);
  });

  test("rows the host did not take of the table's last page are not counted, and are there to go on with", async () => {
    const { table, read } = reading(numbered(60));
    const source = await read(501);
    expect((await pull(source, 10)).rows).toHaveLength(10);
    expect(await source.close()).toEqual({
      warnings: [{ message: "1 request evaluated 60 items and answered 10." }],
    });
    expect((await drain(await read(501, 10))).ids).toEqual(upTo(10, 60));
    expect(table.requests).toHaveLength(1);
  });

  test("items of the server's page past the limit are kept", async () => {
    const { table, read } = reading(numbered(40), {
      serverPage: 20,
      answers: ({ id }) => Number((id as { N: string }).N) >= 10,
    });
    // The first request evaluates 15 and answers 5, so the second is without a limit and answers more than are missing.
    expect((await drain(await read(15))).ids).toEqual(upTo(10, 25));
    expect(table.requests).toHaveLength(2);
    expect((await drain(await read(8, 14))).ids).toEqual(upTo(24, 32));
    expect(table.requests).toHaveLength(2);
  });

  test("the page that is kept is counted with the bytes of its answer", async () => {
    const { positions, read } = reading(numbered(3));
    const kept = spyOn(positions, "keep");
    await drain(await read(2));
    const bytes = JSON.stringify({ Items: numbered(2), ScannedCount: 2, LastEvaluatedKey: { at: "2" } }).length;
    expect(kept.mock.calls).toMatchObject([[{ from: 0, bytes }]]);
  });

  test("two results are continued side by side, however far each of them goes", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    await drain(await read(5));
    await drain(await read(5, 0, SELECT));
    for (let offset = 5; offset < 50; offset += 5) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      expect((await drain(await read(5, offset))).ids).toEqual(upTo(offset, offset + 5));
    }
    expect((await drain(await read(5, 5, SELECT))).ids).toEqual(upTo(5, 10));
    expect(table.requests.at(-1)?.body).toMatchObject({ NextToken: "5" });
  });

  test("a later page that failed can be asked for again", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    await drain(await read(10));
    const source = await read(50, 10);
    expect((await pull(source)).rows).toHaveLength(10);
    expect((await pull(source)).rows).toHaveLength(10);
    table.gate = Promise.reject(new Error("throttled"));
    await expect(pull(source)).rejects.toThrow("throttled");
    await source.close();
    expect((await drain(await read(5, 10))).ids).toEqual(upTo(10, 15));
  });

  test("an offset at the end of the held page, with nothing behind it, is an empty end", async () => {
    const { table, read } = reading(numbered(10));
    await drain(await read(10));
    expect(await drain(await read(5, 10))).toMatchObject({ ids: [], names: [] });
    expect(table.requests).toHaveLength(1);
  });

  test("a page that is not held is refused before a request", async () => {
    const { table, read } = reading(numbered(10));
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await drain(await read(6));
    await drain(await read(6, 0, SELECT));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
    expect(table.requests).toHaveLength(3);
  });
});

describe("the columns", () => {
  test("are those of all the items an answer has for the page, by name, in however many batches these are made", async () => {
    const note = { S: "x".repeat(3_000) };
    const items = numbered(700, (at) => ({ note, ...(at === 400 ? { age: { N: "1" } } : {}) }));
    const { table, read } = reading(items.map((item, at) => (at === 550 ? { ...item, past: { N: "1" } } : item)));
    const source = await read(501);
    expect(source.columns.map(({ name }) => name)).toEqual(["age", "id", "note"]);
    expect((await pull(source, 100)).newColumns).toBeUndefined();
    await source.close();
    // The rest of the page is held, and what it holds past the page brings no column either.
    const rest = await read(401, 100);
    expect(rest.columns.map(({ name }) => name)).toEqual(["age", "id", "note"]);
    expect((await drain(rest)).names).toEqual(["age", "id", "note"]);
    expect(table.requests).toHaveLength(1);
  });

  test("a later answer brings its own once, in however many batches its items are made", async () => {
    const items = numbered(3_000, (at) => (at < 1_500 ? {} : { late: { N: "1" } }));
    const { read } = reading(items, { serverPage: 1_500 });

    const { ids, names } = await drain(await read(3_000));

    expect(names).toEqual(["id", "late"]);
    expect(ids).toHaveLength(3_000);
  });

  test("an answer that goes past the page brings those of the page alone", async () => {
    const items = numbered(40, (at) => ({ [at < 15 ? "a" : at < 25 ? "b" : "past"]: { S: "x" } }));
    const { table, read } = reading(items, {
      serverPage: 20,
      answers: ({ id }) => Number((id as { N: string }).N) >= 10,
    });
    const { rows, names } = await drain(await read(15));
    expect(rows.map(([, id]) => id)).toEqual(upTo(10, 25));
    expect(names).toEqual(["a", "id", "b"]);
    expect(table.requests).toHaveLength(2);
  });

  test("a number past a double's range is refused, as any the server did not write as a text", async () => {
    for (const odd of [{ QQ: Infinity }, { L: [{ QQ: -Infinity }] }, { toString: { QQ: 0 }, valueOf: Infinity }]) {
      // oxlint-disable-next-line no-await-in-loop -- one value after the other.
      const source = await reading(numbered(1, () => ({ odd }))).read(5);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(pull(source)).rejects.toMatchObject({
        message: expect.stringContaining("digits of it may be lost"),
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await source.close();
    }
  });

  test("a value the API does not have leaves the other rows readable, and one with a bare number is refused without its name", async () => {
    const { read } = reading(numbered(3, (at) => (at === 1 ? { odd: { FOO: "x" } } : {})));
    expect((await drain(await read(5))).rows).toEqual([[0], [1, { FOO: "x" }], [2]].map(([id, odd]) => [id, odd]));
    const source = await reading(numbered(3, (at) => (at === 1 ? { odd: { NS: [1, 2] } } : {}))).read(5);
    await expect(pull(source)).rejects.toMatchObject({
      kind: "query",
      message: expect.not.stringContaining("odd"),
    });
    await source.close();
  });

  test("an attribute named like a member every object has is there only where the item has it", async () => {
    const { read } = reading(numbered(2, (at) => (at === 0 ? { constructor: { S: "own" } } : {})));
    const { names, rows } = await drain(await read(5));
    expect(names).toEqual(["constructor", "id"]);
    expect(rows).toEqual([
      ["own", 0],
      [undefined, 1],
    ]);
  });

  test("are those of the first page's rows, and a later page adds its own", async () => {
    const { read } = reading(
      numbered(4, (at) => ({ [at < 2 ? "b" : "a"]: { S: "x" } })),
      { serverPage: 2 },
    );
    const { names, rows } = await drain(await read(4));
    expect(names).toEqual(["b", "id", "a"]);
    expect(rows).toEqual([
      ["x", 0],
      ["x", 1],
      [undefined, 2, "x"],
      [undefined, 3, "x"],
    ]);
  });

  test("the row past the page brings none that no answered row has", async () => {
    const { read } = reading(
      numbered(3, (at) => (at === 2 ? { late: { S: "x" } } : {})),
      {
        answers: () => true,
        serverPage: 3,
      },
    );
    const first = await read(3);
    await pull(first, 2);
    await first.close();
    expect((await drain(await read(1, 1))).names).toEqual(["id"]);
  });

  test("more than 1,000 end the result with a refusal", async () => {
    const wide = (at: number) => Object.fromEntries(upTo(0, 600).map((each) => [`a${at}-${each}`, { S: "" }]));
    const { read } = reading(numbered(2, wide), { serverPage: 1 });
    const source = await read(2);
    await pull(source);
    await expect(pull(source)).rejects.toMatchObject({ kind: "byte-budget-refusal" });
    await source.close();
  });

  test("a document whose number lost digits goes with its text, under its row and column", async () => {
    const big = { M: { n: { N: "9007199254740993" } } };
    const { read } = reading(
      numbered(4, (at) => (at % 2 === 1 ? { doc: big } : {})),
      { serverPage: 2 },
    );
    const source = await read(4);
    await drain(source);
    const text = '{"n":9007199254740993}';
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 0, text },
      { row: 3, column: 0, text },
    ]);
  });
});

describe("the bound of 32 requests", () => {
  const nothing = { serverPage: 1, answers: () => false };

  test.each([
    [SCAN, "Read a part of the table with Segment and TotalSegments."],
    [{ ...SCAN, operation: "Query" } as const, "Narrow KeyConditionExpression."],
    [SELECT, "Name the partition key in WHERE."],
  ])("ends the result, and says the way on", async (request, way) => {
    const { table, read } = reading(numbered(100), nothing);
    const { end, ids } = await drain(await read(10, 0, request));
    expect(ids).toEqual([]);
    expect(table.requests).toHaveLength(32);
    const message = (end as { warnings: { message: string }[] }).warnings.map((each) => each.message).join(" ");
    expect(message).toContain(`The run stopped there, before the end: 32 requests are the most of one run. ${way}`);
    expect(end).not.toHaveProperty("rowCount");
  });
});

describe("the close", () => {
  test("before the end sends nothing more, and states no count", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    const source = await read(50);
    await pull(source, 1);
    expect(await source.close()).toEqual({
      warnings: [{ message: "1 request evaluated 10 items and answered 1." }],
    });
    expect(table.requests).toHaveLength(1);
  });

  test("while a request runs ends it, and the page before it is the one that is kept", async () => {
    const { table, read, run } = reading(numbered(100), { serverPage: 10 });
    const source = await read(50);
    await pull(source);
    table.gate = new Promise(() => undefined);
    const pulling = pull(source).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await source.close();
    expect(run.signal.aborted).toBe(true);
    expect(await pulling).toBe("aborted");
    // The next read asks for the ended page again, from the same key.
    expect((await drain(await read(5, 10))).ids).toEqual(upTo(10, 15));
    expect(table.requests.slice(1).map(({ body }) => body.ExclusiveStartKey)).toEqual([{ at: "10" }, { at: "10" }]);
  });

  test("waits until the request it stopped is over", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    const source = await read(50);
    await pull(source);
    let over = false;
    // The request goes on for a while after it was told to stop.
    table.gate = Bun.sleep(20).then(() => {
      over = true;
    });
    table.stops = false;
    const pulling = pull(source);
    await source.close();
    expect(over).toBe(true);
    await pulling;
  });

  test("of a later page while a request runs keeps the page that was read last", async () => {
    const { table, positions, read } = reading(numbered(100), { serverPage: 10 });
    // Held by an earlier run, since the close of one here would end the requests of the next.
    positions.keep({ statement: SCAN.text, from: 0, items: textsOf(numbered(10)), next: { at: "10" }, bytes: 1 });
    const source = await read(50, 10);
    for (const _ of [10, 20]) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      expect((await pull(source)).rows).toHaveLength(10);
    }
    table.gate = new Promise(() => undefined);
    const pulling = pull(source).catch((error: Error) => error.message);
    await source.close();
    expect(await pulling).toBe("aborted");
    expect((await drain(await read(5, 30))).ids).toEqual(upTo(30, 35));
  });

  test("a later page that fails is told by its pull alone, and the result can go on after it", async () => {
    const { table, read } = reading(numbered(100), { serverPage: 10 });
    const source = await read(50);
    await pull(source);
    table.gate = Promise.reject(new Error("throttled"));
    await expect(pull(source)).rejects.toThrow("throttled");
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 10))).ids).toEqual(upTo(10, 15));
  });

  test("a run whose first request fails holds nothing", async () => {
    const { table, read } = reading(numbered(100));
    table.gate = Promise.reject(new Error("refused"));
    await expect(read(50)).rejects.toThrow("refused");
    await expect(read(5, 10)).rejects.toMatchObject({ kind: "offset-unsupported" });
  });
});
