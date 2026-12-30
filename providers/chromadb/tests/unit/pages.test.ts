/**
 * A result read page by page, over a collection that answers as Chroma does: that a request is sent for a pull that
 * needs it and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { pagedRead } from "../../src/pages";
import { createPositions, type Positions } from "../../src/positions";
import { type EditorRequest, readRequest } from "../../src/request";
import { createRuns, type Run } from "../../src/runs";
import {
  idAt,
  numbered,
  type PagedCollection,
  pagedCollection,
  type PagedCollectionOptions,
  type StoredRecord,
} from "../helpers/paged-collection";
import { refused } from "../helpers/scripted";

const GET = '{"get": {"collection": "c", "include": ["metadatas"]}}';
const text = (rest: string) => `{"get": {"collection": "c", "include": ["metadatas"], ${rest}}}`;
const PLACE = { database: "d", id: "i" };

interface Reading {
  /** What the reads answered beside their rows. */
  readonly said: string[];
  /** How often the collection was asked for by its name. */
  readonly located: () => number;
  readonly collection: PagedCollection;
  readonly positions: Positions;
  readonly run: Run;
  read(limit?: number, offset?: number, statement?: string): Promise<ResultSource>;
}

function reading(records: readonly StoredRecord[], options: PagedCollectionOptions = {}): Reading {
  const run = createRuns().start(undefined);
  const collection = pagedCollection(records, { ...options, signal: run.signal });
  const positions = createPositions();
  const said: string[] = [];
  let located = 0;
  return {
    said,
    located: () => located,
    collection,
    positions,
    run,
    async read(limit, offset = 0, statement = GET) {
      const { result, notices } = await pagedRead({
        send: collection.send,
        positions,
        run,
        request: readRequest(statement) as EditorRequest,
        text: statement,
        page: limit === undefined ? { unlimited: true } : { limit, offset },
        async locate() {
          located += 1;
          return PLACE;
        },
      });
      said.push(...notices);
      return result;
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

const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => idAt(from + at));
/** The parts that were asked for, without the looks at the ids before them. */
const asked = ({ bodies }: PagedCollection) =>
  bodies()
    .filter(({ include }) => (include as string[]).length > 0)
    .map(({ offset, limit }) => [offset, limit]);

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, and the next only once those rows are taken", async () => {
    const { collection, read } = reading(numbered(700));
    const source = await read(600);
    expect((await pull(source, 200)).rows).toHaveLength(200);
    expect((await pull(source)).rows).toHaveLength(50);
    expect(collection.requests).toHaveLength(1);
    expect((await pull(source)).rows).toHaveLength(250);
    expect(await pull(source)).toMatchObject({ done: true, rows: { length: 100 } });
    expect(asked(collection)).toEqual([
      [0, 250],
      [250, 250],
      [500, 100],
    ]);
    expect(await source.close()).toEqual({});
  });

  test.each([
    [0, 1],
    [249, 1],
    [250, 2],
    [251, 2],
    [500, 3],
  ])("%d records are read to the end in %d parts, and none is asked for after a short part", async (count, parts) => {
    const { collection, read } = reading(numbered(count));
    expect(await drain(await read())).toMatchObject({ ids: upTo(0, count), end: { rowCount: count } });
    expect(asked(collection)).toHaveLength(parts);
  });

  test("the limit and the offset of the text are those of the whole result, over every page", async () => {
    const statement = text('"limit": 7, "offset": 3');
    const { collection, read } = reading(numbered(100));
    expect((await drain(await read(5, 0, statement))).ids).toEqual(upTo(3, 8));
    expect((await drain(await read(5, 5, statement))).ids).toEqual(upTo(8, 10));
    expect(asked(collection)).toEqual([
      [3, 5],
      [8, 2],
    ]);
    // The ids the text leaves out are looked at only where the read may have a second part.
    expect(collection.bodies()).toHaveLength(5);
    const alone = reading(numbered(100));
    await drain(await alone.read(50, 0, statement));
    expect(alone.collection.requests).toHaveLength(1);
    expect((await drain(await read(50, 0, statement))).end).toEqual({ rowCount: 7 });
    const border = reading(numbered(1_000));
    expect((await drain(await border.read(undefined, 0, text('"limit": 250')))).ids).toEqual(upTo(0, 250));
    expect(border.collection.requests).toHaveLength(1);
  });
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, answered first by the next one, and the collection is not asked for again", async () => {
    const { collection, read, located } = reading(numbered(1_200));
    expect((await drain(await read(251))).ids).toEqual(upTo(0, 251));
    const second = await read(251, 250);
    // The held row states the columns, so nothing was asked yet.
    expect(asked(collection)).toHaveLength(2);
    expect((await drain(second)).ids).toEqual(upTo(250, 501));
    expect((await drain(await read(1_000, 500))).ids).toEqual(upTo(500, 1_200));
    expect(located()).toBe(1);
    expect(new Set(collection.requests.map(({ database, id }) => `${database}/${id}`))).toEqual(new Set(["d/i"]));
  });

  test("a page cut by its bytes goes on inside the server's part, from memory", async () => {
    const { collection, read } = reading(numbered(30));
    const source = await read(20);
    await pull(source, 7);
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 7))).ids).toEqual(upTo(7, 12));
    expect(collection.requests).toHaveLength(1);
  });

  test("records deleted between two pages leave none out", async () => {
    const { collection, read } = reading(numbered(1_000));
    await drain(await read(500));
    collection.records = collection.records.slice(298);
    expect((await drain(await read(500, 500))).ids).toEqual(upTo(500, 1_000));
  });

  test("a page behind many records that were added again is a few requests", async () => {
    const { collection, read } = reading(numbered(1_000));
    await drain(await read(501));
    collection.records = [...collection.records.slice(250), ...collection.records.slice(0, 250)];
    expect((await drain(await read(500, 500))).ids).toEqual(upTo(500, 1_000));
    const before = collection.requests.length;
    // The 250 that were read stand behind the last one now, and nothing after them.
    expect((await drain(await read(501, 1_000))).ids).toEqual([]);
    expect(collection.requests.length - before).toBeLessThan(6);
  });

  test("a part asked for whole gives no row past the page, and none past the limit of the text", async () => {
    const statement = text('"limit": 602');
    const { collection, read } = reading(numbered(600));
    await drain(await read(500, 0, statement));
    // 100 that were read are added again, and 50 new ones behind them.
    const { records } = collection;
    const added = Array.from({ length: 50 }, (_, at) => ({ id: `new${at}` }));
    collection.records = [...records.slice(100), ...records.slice(0, 100), ...added];
    expect((await drain(await read(100, 500, statement))).ids).toEqual(upTo(500, 600));
    expect((await drain(await read(1, 600, statement))).ids).toEqual(["new0"]);
    expect(
      asked(collection)
        .slice(-2)
        .map(([, limit]) => limit),
    ).toEqual([1, 250]);
    const before = collection.requests.length;
    expect((await drain(await read(500, 601, statement))).ids).toEqual(["new1"]);
    expect(collection.requests).toHaveLength(before);
  });

  test("two results are continued side by side, however far each of them goes", async () => {
    const { read } = reading(numbered(100));
    const other = text('"offset": 50');
    await drain(await read(5));
    await drain(await read(5, 0, other));
    for (let offset = 5; offset < 50; offset += 5) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      expect((await drain(await read(5, offset))).ids).toEqual(upTo(offset, offset + 5));
    }
    expect((await drain(await read(5, 5, other))).ids).toEqual(upTo(55, 60));
  });

  test("a page that is not held is refused before a request", async () => {
    const { collection, read, located } = reading(numbered(10));
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(located()).toBe(0);
    await drain(await read(6));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
    expect(collection.requests).toHaveLength(2);
  });

  test("a collection that is gone by then ends the read with the way on", async () => {
    const { collection, read } = reading(numbered(1_000));
    const source = await read();
    await pull(source);
    const gone = refused(404, "NotFoundError", "Collection [i] does not exist.", { route: "get", ...PLACE });
    collection.gate = Promise.reject(gone);
    await expect(pull(source)).rejects.toMatchObject({
      kind: "query",
      message: "The collection was removed, or made again under its name, while this ran. Run it again.",
    });
    await source.close();
  });
});

describe("a part that is too large", () => {
  const large = (count: number, characters: number) =>
    numbered(count, () => ({ metadata: { text: "x".repeat(characters) } }));

  const limits = (collection: PagedCollection) => asked(collection).map(([, limit]) => limit);

  test("is asked for again with fewer records, and the number grows again behind small answers", async () => {
    const { collection, read } = reading(large(120, 1_000), { mostCharacters: 40_000 });
    expect((await drain(await read(60))).ids).toEqual(upTo(0, 60));
    expect(limits(collection)).toEqual([60, 15, 30, 15]);
  });

  test("because of one large record leaves no long run of small ones behind it", async () => {
    const records = numbered(1_000, (at) => (at === 0 ? { metadata: { text: "x".repeat(5 * 1_048_576) } } : {}));
    const { collection, read } = reading(records);
    expect((await drain(await read())).ids).toEqual(upTo(0, 1_000));
    expect(limits(collection).slice(0, 15)).toEqual([250, 62, 15, 3, 1, 1, 2, 4, 8, 16, 32, 64, 128, 250, 250]);
  });

  test("grows again whatever the ids take that the read keeps", async () => {
    // The ids of 9,000 records with 200 characters each take more than 2 MiB themselves.
    const records = numbered(11_000, (at) => ({
      id: `${"i".repeat(200)}${at}`,
      ...(at === 9_000 ? { metadata: { text: "x".repeat(5 * 1_048_576) } } : {}),
    }));
    const { collection, read } = reading(records);
    expect((await drain(await read())).ids).toHaveLength(11_000);
    expect(limits(collection).length).toBeLessThan(70);
  });

  test("grows no more where an answer takes over half of the 4 MiB, and never because a page ends", async () => {
    const { collection, read } = reading(large(320, 60_000));
    expect((await drain(await read(160))).ids).toEqual(upTo(0, 160));
    expect(limits(collection)).toEqual([160, 40, 40, 40, 40]);
    // The next page starts with that number.
    expect((await drain(await read(160, 160))).ids).toEqual(upTo(160, 320));
    expect(new Set(limits(collection).slice(1))).toEqual(new Set([40]));

    const few = reading(numbered(200));
    await drain(await few.read(3));
    await drain(await few.read(100, 3));
    expect(limits(few.collection)).toEqual([3, 100]);
  });

  test("of several records is one of more than 4 MiB, and one record may have a whole answer", async () => {
    const { collection, read } = reading(large(100, 60_000));
    expect((await drain(await read(100))).ids).toEqual(upTo(0, 100));
    // The looks between the parts ask for ids alone.
    const bounds = ({ requests, bodies }: typeof collection) =>
      bodies().flatMap(({ include }, at) => ((include as string[]).length === 0 ? [] : [requests[at]?.maxMib]));
    expect(limits(collection)).toEqual([100, 25, 50, 25]);
    expect(new Set(bounds(collection))).toEqual(new Set([4]));

    const wide = reading(large(2, 5 * 1_048_576));
    expect((await drain(await wide.read(2))).ids).toEqual(upTo(0, 2));
    expect(asked(wide.collection).map(([, limit], at) => [limit, bounds(wide.collection)[at]])).toEqual([
      [2, 4],
      [1, undefined],
      [1, undefined],
    ]);
  });

  test("with one record alone ends the run with the way on", async () => {
    const { collection, read } = reading(large(3, 1_000), { mostCharacters: 900 });
    await expect(read()).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "One record here is more than one answer may hold: 32 MiB or 1,000,000 values. Leave embeddings or documents out of include.",
    });
    expect(asked(collection).map(([, limit]) => limit)).toEqual([250, 62, 15, 3, 1]);
  });
});

describe("the columns", () => {
  test("are the record's own and those of the first part, and a later part adds its own", async () => {
    const { read } = reading(numbered(251, (at) => ({ metadata: at === 250 ? { late: "x" } : { early: at } })));
    const { names, rows } = await drain(await read());
    expect(names).toEqual(["id", "early", "late"]);
    expect([rows[0], rows[250]]).toEqual([
      ["r0", 0],
      ["r250", undefined, "x"],
    ]);
    // An empty result still says what a record would show.
    expect((await reading([]).read()).columns.map(({ name }) => name)).toEqual(["id"]);
  });

  test("a value whose number a double would change goes with its text, under its row and column", async () => {
    const big = JSON.rawJSON("9007199254740993");
    const { read } = reading(numbered(4, (at) => (at % 2 === 1 ? { metadata: { n: [big] } } : {})));
    const source = await read();
    expect((await drain(source)).rows[1]).toEqual(["r1", ["9007199254740993"]]);
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 1, text: "[9007199254740993]" },
      { row: 3, column: 1, text: "[9007199254740993]" },
    ]);
  });
});

describe("the close", () => {
  const long = "k".repeat(1_001);
  const said = ({ warnings = [] }: { warnings?: readonly { message: string }[] }) =>
    warnings.map(({ message }) => message);

  test("says what only a later part brought, and nothing the first one said", async () => {
    const once = reading(numbered(600, () => ({ metadata: { [long]: 1 } })));
    expect(said((await drain(await once.read())).end as never)).toEqual([]);
    expect(once.said).toHaveLength(1);
    const later = reading(numbered(251, (at) => (at === 250 ? { metadata: { [long]: 1 } } : {})));
    const { end } = await drain(await later.read());
    expect(later.said).toEqual([]);
    expect(said(end as never)).toEqual([expect.stringContaining("1 metadata key that is longer than")]);
  });

  test("before the end sends nothing more, and states no count", async () => {
    const { collection, read } = reading(numbered(1_000));
    const source = await read();
    await pull(source, 1);
    expect(await source.close()).toEqual({});
    expect(collection.requests).toHaveLength(1);
  });

  test("while a request runs ends it, and the part before it is the one that is kept", async () => {
    const { collection, read, run } = reading(numbered(1_000));
    const source = await read(1_000);
    await pull(source);
    collection.gate = new Promise(() => undefined);
    const pulling = pull(source).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await source.close();
    expect(run.signal.aborted).toBe(true);
    expect(await pulling).toBe("aborted");
    // The next read asks for the ended part again, from the same place.
    expect((await drain(await read(5, 250))).ids).toEqual(upTo(250, 255));
    expect(asked(collection)).toEqual([
      [0, 250],
      [250, 250],
      [250, 5],
    ]);
  });

  test("a later page that failed is told by its pull alone, and can be asked for again", async () => {
    const { collection, read } = reading(numbered(2_000));
    await drain(await read(250));
    const source = await read(1_500, 250);
    expect((await pull(source)).rows).toHaveLength(250);
    collection.gate = Promise.reject(new Error("broken"));
    await expect(pull(source)).rejects.toThrow("broken");
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 250))).ids).toEqual(upTo(250, 255));
  });

  test("a run whose first request fails holds nothing", async () => {
    const { collection, read } = reading(numbered(100));
    collection.gate = Promise.reject(new Error("refused"));
    await expect(read(50)).rejects.toThrow("refused");
    await expect(read(5, 10)).rejects.toMatchObject({ kind: "offset-unsupported" });
  });
});
