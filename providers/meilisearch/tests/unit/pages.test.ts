/**
 * A result read page by page, over an index that answers as Meilisearch does: that a request is sent for a pull that
 * needs it and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { documentsReader } from "../../src/documents";
import { pagedRead } from "../../src/pages";
import { createPositions } from "../../src/positions";
import { type ReadRequest, readRequest } from "../../src/request";
import { createRuns, type Run } from "../../src/runs";
import { hitsOf } from "../../src/search";
import { numbered, type PagedIndex, pagedIndex, type PagedIndexOptions, type Stored } from "../helpers/paged-index";
import { NO_INDEX, scripted } from "../helpers/scripted";

const text = (rest: object = {}) => JSON.stringify({ documents: { index: "i", ...rest } });
const ALL = text();

interface Reading {
  readonly index: PagedIndex;
  readonly run: Run;
  read(limit?: number, offset?: number, statement?: string): Promise<ResultSource>;
}

function reading(documents: readonly Stored[], options: PagedIndexOptions = {}): Reading {
  const run = createRuns().start(undefined);
  const index = pagedIndex(documents, { ...options, signal: run.signal });
  const positions = createPositions();
  return {
    index,
    run,
    read(limit, offset = 0, statement = ALL) {
      const request = readRequest(statement) as ReadRequest;
      return pagedRead({
        send: index.send,
        positions,
        run,
        text: statement,
        limit: request.limit,
        narrowed: "fields",
        page: limit === undefined ? { unlimited: true } : { limit, offset },
        start: () => documentsReader(index.send, request),
      });
    },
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
/** The parts that were asked for, without the looks at the ids and the reads by id. */
const asked = ({ bodies }: PagedIndex) =>
  bodies()
    .filter(({ fields, ids }) => fields === undefined && ids === undefined)
    .map(({ offset, limit }) => [offset, limit]);

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, and the next only once those rows are taken", async () => {
    const { index, read } = reading(numbered(1_400));
    const source = await read(1_200);
    expect((await pull(source, 200)).rows).toHaveLength(200);
    expect((await pull(source)).rows).toHaveLength(300);
    expect(asked(index)).toHaveLength(1);
    expect((await pull(source)).rows).toHaveLength(500);
    expect(await pull(source)).toMatchObject({ done: true, rows: { length: 200 } });
    expect(asked(index)).toEqual([
      [0, 500],
      [500, 500],
      [1_000, 200],
    ]);
    expect(await source.close()).toEqual({});
  });

  test.each([
    [0, 1],
    [499, 1],
    [500, 2],
    [501, 2],
    [1_000, 3],
  ])("%d documents are read to the end in %d parts, and none is asked for after a short part", async (count, parts) => {
    const { index, read } = reading(numbered(count));
    expect(await drain(await read())).toMatchObject({ ids: upTo(0, count), end: { rowCount: count } });
    expect(asked(index)).toHaveLength(parts);
  });

  test("the limit and the offset of the text are those of the whole result, over every page", async () => {
    const statement = text({ limit: 7, offset: 3 });
    const { index, read } = reading(numbered(100));
    expect((await drain(await read(5, 0, statement))).ids).toEqual(upTo(3, 8));
    expect((await drain(await read(5, 5, statement))).ids).toEqual(upTo(8, 10));
    expect(asked(index)).toEqual([
      [3, 5],
      [8, 2],
    ]);
    expect((await drain(await read(50, 0, statement))).end).toEqual({ rowCount: 7 });
    const border = reading(numbered(1_000));
    expect((await drain(await border.read(undefined, 0, text({ limit: 500 })))).ids).toEqual(upTo(0, 500));
    // The index is looked at once for its primary key.
    expect(border.index.requests).toHaveLength(2);
  });
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, and answered first by the next one", async () => {
    const { index, read } = reading(numbered(1_200));
    expect((await drain(await read(501))).ids).toEqual(upTo(0, 501));
    const before = index.requests.length;
    const second = await read(501, 500);
    // The held row states the columns, so nothing was asked yet.
    expect(index.requests).toHaveLength(before);
    expect((await drain(second)).ids).toEqual(upTo(500, 1_001));
    expect((await drain(await read(1_000, 1_000))).ids).toEqual(upTo(1_000, 1_200));
  });

  test("a page cut by its bytes goes on inside the server's part, from memory", async () => {
    const { index, read } = reading(numbered(30));
    const source = await read(20);
    await pull(source, 7);
    expect(await source.close()).toEqual({});
    const before = index.requests.length;
    expect((await drain(await read(5, 7))).ids).toEqual(upTo(7, 12));
    expect(index.requests).toHaveLength(before);
  });

  test("documents deleted between two pages leave none out", async () => {
    const { index, read } = reading(numbered(2_000));
    await drain(await read(1_000));
    index.remove(upTo(0, 298));
    const { ids } = await drain(await read(1_000, 1_000));
    expect(ids.toSorted((left, right) => Number(left) - Number(right))).toEqual(upTo(1_000, 2_000));
  });

  test("a part that brings no new document is followed by a whole one", async () => {
    const { index, read } = reading(numbered(600));
    await drain(await read(500));
    // Those that were read stand behind the others now.
    index.remove(upTo(0, 500));
    index.add(numbered(500).map(({ id }) => ({ id: id + 10_000 })));
    index.add(numbered(500));
    const { ids } = await drain(await read(2_000, 500));
    expect(ids.filter((id) => Number(id) < 600)).toEqual(upTo(500, 600));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a page that is not held is refused before a request", async () => {
    const { index, read } = reading(numbered(10));
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(index.requests).toEqual([]);
    await drain(await read(6));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
  });

  test("an index that is gone by then ends the read with its name", async () => {
    const { index, read } = reading(numbered(1_000));
    const source = await read();
    await pull(source);
    index.gate = Promise.reject(NO_INDEX({ route: "fetch", index: "i" }));
    await expect(pull(source)).rejects.toMatchObject({ kind: "query", message: 'The index "i" does not exist.' });
    await source.close();
  });
});

describe("a part that is too large", () => {
  const large = (count: number, characters: number) => numbered(count, () => ({ text: "x".repeat(characters) }));

  const limits = (index: PagedIndex) => asked(index).map(([, limit]) => limit);

  test("is asked for again with fewer documents, and the number grows again behind small answers", async () => {
    const { index, read } = reading(large(120, 1_000), { mostCharacters: 40_000 });
    expect((await drain(await read(60))).ids).toEqual(upTo(0, 60));
    expect(limits(index)).toEqual([60, 7, 14, 28, 11]);
  });

  test("because of one large document leaves no long run of small ones behind it", async () => {
    const documents = numbered(1_500, (at) => (at === 0 ? { text: "x".repeat(5 * 1_048_576) } : {}));
    const { index, read } = reading(documents);
    expect((await drain(await read())).ids).toEqual(upTo(0, 1_500));
    expect(limits(index).slice(0, 15)).toEqual([500, 62, 7, 1, 1, 2, 4, 8, 16, 32, 64, 128, 256, 500, 500]);
  });

  test("grows no more where an answer takes over half of the 4 MiB, and never because a page ends", async () => {
    const { index, read } = reading(large(640, 60_000));
    expect((await drain(await read(320))).ids).toEqual(upTo(0, 320));
    expect(limits(index)).toEqual([320, 40, 40, 40, 40, 40, 40, 40, 40]);
    // The next page starts with that number.
    expect((await drain(await read(320, 320))).ids).toEqual(upTo(320, 640));
    expect(new Set(limits(index).slice(1))).toEqual(new Set([40]));

    const few = reading(numbered(200));
    await drain(await few.read(3));
    await drain(await few.read(100, 3));
    expect(limits(few.index)).toEqual([3, 100]);
  });

  test("holds for a search and for the documents that are read by their ids as well", async () => {
    const bounds: unknown[] = [];
    const search = scripted({
      pagination: { maxTotalHits: 1_000 },
      search: { hits: [{ id: 1 }], estimatedTotalHits: 1 },
    });
    const { reader } = hitsOf(search.send, readRequest('{"search":{"index":"i","q":"x"}}') as ReadRequest, 0);
    await reader.next(2, true);
    await reader.next(1, true);
    bounds.push(...search.requests.flatMap(({ route, maxMib }) => (route === "search" ? [maxMib] : [])));
    expect(bounds).toEqual([4, undefined]);

    const { index, read } = reading(numbered(1_500));
    const source = await read();
    await pull(source, 500);
    index.remove(upTo(0, 10));
    index.add(numbered(1_500).slice(1_490));
    await drain(source);
    index.remove([]);
    const byIds = index.requests.filter(({ route, body }) => route === "fetch" && body?.includes('"ids":['));
    expect(byIds.map(({ maxMib }) => maxMib)).toEqual(byIds.map(() => 4));
    expect(byIds.length).toBeGreaterThan(0);
  });

  test("of several documents is one of more than 4 MiB, and one document may have a whole answer", async () => {
    const { index, read } = reading(large(100, 60_000));
    expect((await drain(await read(100))).ids).toEqual(upTo(0, 100));
    const bounds = ({ requests }: typeof index) =>
      requests.flatMap(({ route, maxMib }) => (route === "fetch" ? [maxMib] : []));
    expect(limits(index)).toEqual([100, 12, 24, 48, 16]);
    expect(new Set(bounds(index))).toEqual(new Set([4]));

    const wide = reading(large(2, 5 * 1_048_576));
    expect((await drain(await wide.read(2))).ids).toEqual([0, 1]);
    expect(asked(wide.index).map(([, limit], at) => [limit, bounds(wide.index)[at]])).toEqual([
      [2, 4],
      [1, undefined],
      [1, undefined],
    ]);
  });

  test("with one document alone ends the run with the way on", async () => {
    const { index, read } = reading(large(3, 1_000), { mostCharacters: 900 });
    await expect(read()).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "One document here is more than one answer may hold: 32 MiB or 1,000,000 values. Name the fields to read in fields.",
    });
    expect(asked(index).map(([, limit]) => limit)).toEqual([500, 62, 7, 1]);
  });
});

describe("the columns", () => {
  test("are those of the first part, and a later part adds its own", async () => {
    const { read } = reading(numbered(501, (at) => (at === 500 ? { late: "x" } : { early: at })));
    const { names, rows } = await drain(await read());
    expect(names).toEqual(["id", "early", "late"]);
    expect([rows[0], rows[500]]).toEqual([
      [0, 0],
      [500, undefined, "x"],
    ]);
  });

  test("a value whose number a double would change goes with its text, under its row and column", async () => {
    const big = JSON.rawJSON("9007199254740993");
    const { read } = reading(numbered(4, (at) => (at % 2 === 1 ? { n: [big] } : { n: 1 })));
    const source = await read();
    expect((await drain(source)).rows[1]).toEqual([1, ["9007199254740993"]]);
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 1, text: "[9007199254740993]" },
      { row: 3, column: 1, text: "[9007199254740993]" },
    ]);
  });
});

describe("the close", () => {
  test("before the end sends nothing more, and states no count", async () => {
    const { index, read } = reading(numbered(1_000));
    const source = await read();
    await pull(source, 1);
    const before = index.requests.length;
    expect(await source.close()).toEqual({});
    expect(index.requests).toHaveLength(before);
  });

  test("of a full page or a later one states no count", async () => {
    const { read } = reading(numbered(10));
    expect((await drain(await read(10))).end).toEqual({});
    expect((await drain(await read(5))).end).toEqual({});
    expect((await drain(await read(50, 5))).end).toEqual({});
  });

  test("while a request runs ends it, and the part before it is the one that is kept", async () => {
    const { index, read, run } = reading(numbered(2_000));
    const source = await read(1_500);
    await pull(source);
    index.gate = new Promise(() => undefined);
    const pulling = pull(source).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await source.close();
    expect(run.signal.aborted).toBe(true);
    expect(await pulling).toBe("aborted");
    // The next read asks for the ended part again, from the same place.
    expect((await drain(await read(5, 500))).ids).toEqual(upTo(500, 505));
    expect(asked(index)).toEqual([
      [0, 500],
      [500, 500],
      [500, 5],
    ]);
  });

  test("a later page that failed is told by its pull alone, and can be asked for again", async () => {
    const { index, read } = reading(numbered(3_000));
    await drain(await read(500));
    const source = await read(1_500, 500);
    expect((await pull(source)).rows).toHaveLength(500);
    index.gate = Promise.reject(new Error("broken"));
    await expect(pull(source)).rejects.toThrow("broken");
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 500))).ids).toEqual(upTo(500, 505));
  });
});
