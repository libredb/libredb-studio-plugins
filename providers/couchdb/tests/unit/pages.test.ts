/**
 * A result read page by page, over a database that answers as CouchDB does: that a request is sent for a pull that
 * needs it and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { firstCursor } from "../../src/cursors";
import { pagedRead } from "../../src/pages";
import { createPositions, type Positions } from "../../src/positions";
import { type EditorRequest, readRequest } from "../../src/request";
import { createRuns, type Run } from "../../src/runs";
import {
  emitted,
  numbered,
  type PagedDatabase,
  pagedDatabase,
  type PagedDatabaseOptions,
} from "../helpers/paged-database";

const FIND = '{"find": {"db": "d", "selector": {}}}';
const VIEW = '{"view": {"db": "d", "design": "m", "view": "v", "reduce": false}}';
const DOCS = '{"all_docs": {"db": "d", "include_docs": true}}';

interface Reading {
  /** What the reads answered beside their rows. */
  readonly said: string[];
  readonly database: PagedDatabase;
  readonly positions: Positions;
  readonly run: Run;
  read(limit?: number, offset?: number, text?: string): Promise<ResultSource>;
}

function reading(rows: Parameters<typeof pagedDatabase>[0], options: PagedDatabaseOptions = {}): Reading {
  const run = createRuns().start(undefined);
  const database = pagedDatabase(rows, { ...options, signal: run.signal });
  const positions = createPositions();
  const said: string[] = [];
  return {
    said,
    database,
    positions,
    run,
    read: (limit, offset = 0, text = FIND) =>
      pagedRead({
        send: database.send,
        positions,
        run,
        request: readRequest(text) as EditorRequest,
        text,
        page: limit === undefined ? { unlimited: true } : { limit, offset },
        secretForms: [],
      }).then(({ result, notices }) => {
        said.push(...notices);
        return result;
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
const limits = ({ bodies }: PagedDatabase) => bodies().map(({ limit }) => limit);

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, and the next only once those rows are taken", async () => {
    const { database, read } = reading(numbered(1_300));
    const source = await read(1_200);
    expect((await pull(source, 400)).rows).toHaveLength(400);
    expect((await pull(source)).rows).toHaveLength(100);
    expect(database.requests).toHaveLength(1);
    expect((await pull(source)).rows).toHaveLength(500);
    expect(await pull(source)).toMatchObject({ done: true, rows: { length: 200 } });
    expect(limits(database)).toEqual([500, 500, 200]);
    expect(await source.close()).toEqual({});
  });

  test("the end of the documents ends the result", async () => {
    const { database, read } = reading(numbered(7));
    expect(await drain(await read(20))).toMatchObject({ ids: upTo(0, 7), end: { rowCount: 7 } });
    expect(limits(database)).toEqual([20]);
    expect(await drain(await reading([]).read(5))).toMatchObject({ ids: [], names: [], end: { rowCount: 0 } });
  });

  test.each([FIND, VIEW, DOCS])("without a page %s is read to its end", async (text) => {
    const rows = text === FIND ? numbered(1_250) : emitted(upTo(0, 1_250).map((at) => [at, `d${at}`]));
    const { database, read } = reading(rows);
    const { rows: read_, end } = await drain(await read(undefined, 0, text));
    expect(read_).toHaveLength(1_250);
    expect(end).toEqual({ rowCount: 1_250 });
    expect(database.requests).toHaveLength(3);
  });

  test("the limit of the text is the end of the result, over every page", async () => {
    const text = '{"find": {"db": "d", "selector": {}, "limit": 7}}';
    const { database, read } = reading(numbered(100));
    expect((await drain(await read(5, 0, text))).ids).toEqual(upTo(0, 5));
    const second = await drain(await read(5, 5, text));
    expect(second.ids).toEqual([5, 6]);
    expect(limits(database)).toEqual([5, 2]);
    const { end } = await drain(await read(50, 0, text));
    expect(end).toEqual({ rowCount: 7 });
    expect(limits(database)).toEqual([5, 2, 7]);
  });
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, and answered first by the next one", async () => {
    const { database, read } = reading(numbered(1_200));
    expect((await drain(await read(501))).ids).toEqual(upTo(0, 501));
    const second = await read(501, 500);
    // The held row states the columns, so nothing was asked yet.
    expect(database.requests).toHaveLength(2);
    expect((await drain(second)).ids).toEqual(upTo(500, 1_001));
    expect((await drain(await read(501, 1_000))).ids).toEqual(upTo(1_000, 1_200));
  });

  test("a page cut by its bytes goes on inside the server's part, from memory", async () => {
    const { database, read } = reading(numbered(30));
    const source = await read(20);
    await pull(source, 7);
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 7))).ids).toEqual(upTo(7, 12));
    expect(database.requests).toHaveLength(1);
  });

  test("rows of a view are neither lost nor read twice by what is written or deleted in between", async () => {
    const rows = emitted(["b", "d", "f", "h", "j"].map((key) => [key, `id-${key}`]));
    const { database, read } = reading(rows);
    expect((await drain(await read(2, 0, VIEW))).ids).toEqual(["id-b", "id-d"]);
    // A row before the place the read stopped at goes, and two others come.
    database.rows = [
      ...emitted([
        ["a", "id-a"],
        ["c", "id-c"],
      ]),
      ...rows.slice(1),
    ];
    expect((await drain(await read(3, 2, VIEW))).ids).toEqual(["id-f", "id-h", "id-j"]);
  });

  test("the rows of the next documents are read where the one that emitted a key several times is gone", async () => {
    const rows = emitted(["a", "b", "b", "c", "d", "e"].map((key) => [key, `id-${key}`]));
    const without = rows.filter(({ key }) => key !== "b");
    for (const text of [VIEW, VIEW.replace(', "reduce": false', "")]) {
      const { database, read } = reading(rows);
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      expect((await drain(await read(2, 0, text))).ids).toEqual(["id-a", "id-b"]);
      database.rows = without;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await drain(await read(2, 2, text))).ids).toEqual(["id-c", "id-d"]);
    }
    // One that emits the key once more is not read again, and one that emits it less leaves nothing out.
    const { database, read } = reading(emitted([..."abbbbcd"].map((key) => [key, `id-${key}`])));
    expect((await drain(await read(4, 0, VIEW))).ids).toEqual(["id-a", "id-b", "id-b", "id-b"]);
    database.rows = emitted([..."abcd"].map((key) => [key, `id-${key}`]));
    expect((await drain(await read(4, 4, VIEW))).ids).toEqual(["id-c", "id-d"]);
  });

  test("two results are continued side by side, however far each of them goes", async () => {
    const { read } = reading(numbered(100));
    const other = '{"find": {"db": "d", "selector": {}, "skip": 50}}';
    await drain(await read(5));
    await drain(await read(5, 0, other));
    for (let offset = 5; offset < 50; offset += 5) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      expect((await drain(await read(5, offset))).ids).toEqual(upTo(offset, offset + 5));
    }
    expect((await drain(await read(5, 5, other))).ids).toEqual(upTo(55, 60));
  });

  test("an offset at the end of the held part, with nothing behind it, is an empty end", async () => {
    const { database, read } = reading(numbered(9));
    await drain(await read(10));
    // The whole result was read, so nothing of it is held, and it is read again from its start.
    await expect(read(5, 9)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(database.requests).toHaveLength(1);
    const view = reading(
      emitted([
        [1, "a"],
        [2, "b"],
      ]),
    );
    await drain(await view.read(2, 0, VIEW));
    expect(await drain(await view.read(5, 2, VIEW))).toMatchObject({ ids: [], names: [] });
    expect(view.database.requests).toHaveLength(1);
  });

  test("a page that is not held is refused before a request", async () => {
    const { database, read } = reading(numbered(10));
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await drain(await read(6));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
    expect(database.requests).toHaveLength(2);
  });
});

describe("a part that is too large", () => {
  const large = (count: number, characters: number) => numbered(count, () => ({ text: "x".repeat(characters) }));

  test("is asked for again with fewer rows, and the number grows again behind small answers", async () => {
    const { database, read } = reading(large(100, 1_000), { mostCharacters: 40_000 });
    expect((await drain(await read())).ids).toEqual(upTo(0, 100));
    expect(limits(database)).toEqual([500, 125, 31, 62, 15, 30, 60]);
  });

  test("because of one large row leaves no long run of small ones behind it", async () => {
    const rows = numbered(1_500, (at) => (at === 0 ? { text: "x".repeat(5 * 1_048_576) } : {}));
    const { database, read } = reading(rows);
    expect((await drain(await read())).ids).toEqual(upTo(0, 1_500));
    expect(limits(database).slice(0, 16)).toEqual([500, 125, 31, 7, 1, 1, 2, 4, 8, 16, 32, 64, 128, 256, 500, 500]);
  });

  test("grows no more where an answer takes over half of the 4 MiB, and never because a page ends", async () => {
    const { database, read } = reading(large(160, 60_000));
    expect((await drain(await read(160))).ids).toEqual(upTo(0, 160));
    expect(limits(database).slice(0, 5)).toEqual([160, 40, 40, 40, 40]);

    const small = reading(numbered(200));
    await drain(await small.read(3));
    await drain(await small.read(100, 3));
    expect(limits(small.database)).toEqual([3, 100]);
  });

  test.each([
    { form: FIND, rows: numbered(100, () => ({ text: "x".repeat(60_000) })) },
    { form: DOCS, rows: upTo(0, 100).map((at) => ({ id: `d${at}`, key: at, doc: "x".repeat(60_000) })) },
  ])("of several rows is one of more than 4 MiB: $form", async ({ form, rows }) => {
    const { database, read } = reading(rows);
    expect((await drain(await read(100, 0, form))).rows).toHaveLength(100);
    expect(database.requests.map(({ maxMib }) => maxMib)).toEqual([4, 4, 4, 4]);
  });

  test("of one row may be a whole answer", async () => {
    const { database, read } = reading(large(2, 5 * 1_048_576));
    expect((await drain(await read(10))).ids).toEqual([0, 1]);
    expect(database.requests.map(({ maxMib }, at) => [limits(database)[at], maxMib])).toEqual([
      [10, 4],
      [2, 4],
      [1, undefined],
      [1, undefined],
      [1, undefined],
    ]);
  });

  test("the next page starts with the number the last one came to", async () => {
    const { database, read } = reading(large(320, 60_000));
    await drain(await read(160));
    const sent = database.requests.length;
    expect((await drain(await read(160, 160))).ids).toEqual(upTo(160, 320));
    expect(limits(database).slice(sent, sent + 4)).toEqual([40, 40, 40, 40]);
  });

  test("with one row alone ends the run with the way on", async () => {
    const { database, read } = reading(large(3, 1_000), { mostCharacters: 900 });
    await expect(read()).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: expect.stringMatching(/^One document alone .* Name the fields to read in fields\.$/),
    });
    expect(limits(database)).toEqual([500, 125, 31, 7, 1]);
    const rows = emitted([["k".repeat(1_000), "a"]]);
    await expect(reading(rows, { mostCharacters: 900 }).read(undefined, 0, DOCS)).rejects.toMatchObject({
      message: expect.stringContaining("Leave include_docs out"),
    });
  });
});

describe("the columns", () => {
  test("are those of the first part's rows, and a later part adds its own", async () => {
    const { read } = reading(numbered(501, (at) => (at === 500 ? { late: "x" } : {})));
    const { names, rows } = await drain(await read());
    expect(names).toEqual(["_id", "late"]);
    expect([rows[0], rows[500]]).toEqual([[0], [500, "x"]]);
  });

  test("a row the host did not take brings none to the next page's", async () => {
    const { read } = reading(numbered(3, (at) => (at === 0 ? { early: "x" } : {})));
    const first = await read(3);
    await pull(first, 1);
    await first.close();
    expect((await drain(await read(1, 1))).names).toEqual(["_id"]);
  });

  test("a value whose number a double would change goes with its text, under its row and column", async () => {
    const { database, read } = reading([]);
    const text = '{"n":9007199254740993}';
    database.rows = numbered(4, (at) => (at % 2 === 1 ? { doc: { n: JSON.rawJSON("9007199254740993") } } : {}));
    const source = await read();
    expect((await drain(source)).rows[1]).toEqual([1, { n: "9007199254740993" }]);
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 1, text },
      { row: 3, column: 1, text },
    ]);
  });
});

describe("the close", () => {
  const said = ({ warnings = [] }: { warnings?: readonly { message: string }[] }) =>
    warnings.map(({ message }) => message);

  test("says nothing the first part said with the answer, however often the server repeats it", async () => {
    const text = '{"find": {"db": "d", "selector": {"a": 1}, "update": false}}';
    const { read, said: first } = reading(numbered(600), { warning: "No index matches.\nSlow." });
    const { end } = await drain(await read(undefined, 0, text));
    expect(first).toEqual([
      "The index was not brought up to date for this read, so rows may be missing.",
      "No index matches.",
      "Slow.",
    ]);
    expect(said(end as never)).toEqual([]);
  });

  test("says what only a later part brought", async () => {
    const long = "n".repeat(1_001);
    const { read, said: first } = reading(numbered(501, (at) => (at === 500 ? { [long]: 1, [`${long}2`]: 1 } : {})));
    const { names, end } = await drain(await read());
    expect([first, names]).toEqual([[], ["_id"]]);
    expect(said(end as never)).toEqual([
      "A document here has 2 fields whose names are longer than 1,000 characters, which are not shown as columns. An all_docs with its id as key and include_docs shows it whole.",
    ]);
  });

  test("before the end sends nothing more, and states no count", async () => {
    const { database, read } = reading(numbered(1_000));
    const source = await read();
    await pull(source, 1);
    expect(await source.close()).toEqual({});
    expect(database.requests).toHaveLength(1);
  });

  test("while a request runs ends it, and the part before it is the one that is kept", async () => {
    const { database, read, run } = reading(numbered(1_000));
    const source = await read(1_000);
    await pull(source);
    database.gate = new Promise(() => undefined);
    const pulling = pull(source).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await source.close();
    expect(run.signal.aborted).toBe(true);
    expect(await pulling).toBe("aborted");
    // The next read asks for the ended part again, from the same place.
    expect((await drain(await read(5, 500))).ids).toEqual(upTo(500, 505));
    expect(database.bodies().map(({ bookmark }) => bookmark)).toEqual([undefined, "500", "500"]);
  });

  test("of a later page while a request runs keeps the part that was read last", async () => {
    const { database, positions, read } = reading(numbered(1_500));
    // Held by an earlier run, since the close of one here would end the requests of the next.
    const first = firstCursor(readRequest(FIND) as EditorRequest);
    const { rows, next } = first.advance(await database.send(first.request(500)), 500);
    positions.keep({ statement: FIND, from: 0, rows, next, most: 500, bytes: 1 });
    const source = await read(1_000, 500);
    expect((await pull(source)).rows).toHaveLength(500);
    database.gate = new Promise(() => undefined);
    const pulling = pull(source).catch((error: Error) => error.message);
    await source.close();
    expect(await pulling).toBe("aborted");
    expect((await drain(await read(5, 1_000))).ids).toEqual(upTo(1_000, 1_005));
  });

  test("a later page that failed is told by its pull alone, and can be asked for again", async () => {
    const { database, read } = reading(numbered(2_000));
    await drain(await read(500));
    const source = await read(1_500, 500);
    expect((await pull(source)).rows).toHaveLength(500);
    database.gate = Promise.reject(new Error("broken"));
    await expect(pull(source)).rejects.toThrow("broken");
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 500))).ids).toEqual(upTo(500, 505));
  });

  test("a run whose first request fails holds nothing", async () => {
    const { database, read } = reading(numbered(100));
    database.gate = Promise.reject(new Error("refused"));
    await expect(read(50)).rejects.toThrow("refused");
    await expect(read(5, 10)).rejects.toMatchObject({ kind: "offset-unsupported" });
  });
});
