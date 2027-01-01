/**
 * A result read page by page, over a collection that answers as Typesense does: that a request is sent for a pull that
 * needs it and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";
import { type PagedRead, pagedRead } from "../../src/pages";
import { createPositions } from "../../src/positions";
import { hitsReader, usualPageSize } from "../../src/reader";
import { readRequest, type SearchRequest } from "../../src/request";
import { createRuns, type Run } from "../../src/runs";
import { Model } from "../helpers/model";
import { searched, type Searched, type SearchedOptions } from "../helpers/searched";

const text = (rest: object = {}) => JSON.stringify({ search: { collection: "b", q: "*", ...rest } });
const ALL = text();

interface Reading {
  readonly model: Model;
  readonly server: Searched;
  readonly run: Run;
  page(limit?: number, offset?: number, statement?: string): Promise<PagedRead>;
  read(limit?: number, offset?: number, statement?: string): Promise<ResultSource>;
}

function reading(count: number, options: SearchedOptions = {}): Reading {
  const model = new Model("oldest");
  for (let at = 0; at < count; at += 1) model.add(String(at), at, "t");
  const run = createRuns().start(undefined);
  const server = searched(model, options);
  const [positions, pageSize] = [createPositions(), usualPageSize()];
  const page: Reading["page"] = (limit, offset = 0, statement = ALL) => {
    const request = readRequest(statement) as SearchRequest;
    return pagedRead({
      send: server.send,
      positions,
      run,
      text: statement,
      limit: request.limit,
      page: limit === undefined ? { unlimited: true } : { limit, offset },
      start: () => hitsReader(server.send, request, pageSize),
    });
  };
  return { model, server, run, page, read: async (...args) => (await page(...args)).source };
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
  return { ids: rows.map(([id]) => Number(id)), names, rows, end: await source.close() };
}
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);
/** How many rows each request was for. */
const limits = (server: Searched) =>
  server.windows().map((windows) => windows.reduce((sum, [, limit]) => sum + limit - 1, 1));

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, and the next only once those rows are taken", async () => {
    const { server, read } = reading(2_500);
    const source = await read(1_200);
    expect((await pull(source, 200)).rows).toHaveLength(200);
    expect((await pull(source)).rows).toHaveLength(797);
    expect(server.requests).toHaveLength(1);
    expect(await pull(source)).toMatchObject({ done: true, rows: { length: 203 } });
    expect(server.requests).toHaveLength(2);
    expect(await source.close()).toEqual({});
  });

  test.each([
    [0, 1],
    [996, 1],
    [997, 2],
    [998, 2],
  ])("%d documents are read to the end in %d requests, and their number is stated", async (count, requests) => {
    const { server, read } = reading(count);
    expect(await drain(await read())).toMatchObject({ ids: upTo(0, count), end: { rowCount: count } });
    expect(server.requests).toHaveLength(requests);
  });

  test("the limit and the offset of the text are those of the whole result, over every page", async () => {
    const statement = text({ limit: 7, offset: 3 });
    const { read } = reading(100);
    expect((await drain(await read(5, 0, statement))).ids).toEqual(upTo(3, 8));
    expect((await drain(await read(5, 5, statement))).ids).toEqual(upTo(8, 10));
    expect((await drain(await read(50, 0, statement))).end).toEqual({ rowCount: 7 });
  });
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, and answered first by the next one", async () => {
    const { server, read } = reading(1_200);
    expect((await drain(await read(501))).ids).toEqual(upTo(0, 501));
    const before = server.requests.length;
    const second = await read(501, 500);
    // The held row states the columns, so nothing was asked yet.
    expect(server.requests).toHaveLength(before);
    expect((await drain(second)).ids).toEqual(upTo(500, 1_001));
    expect((await drain(await read(1_000, 1_000))).ids).toEqual(upTo(1_000, 1_200));
  });

  test("a page cut by its bytes goes on inside the server's part, from memory", async () => {
    const { server, read } = reading(30);
    const source = await read(20);
    await pull(source, 7);
    expect(await source.close()).toEqual({});
    const before = server.requests.length;
    expect((await drain(await read(5, 7))).ids).toEqual(upTo(7, 12));
    expect(server.requests).toHaveLength(before);
  });

  test.each([
    ["every document", ALL],
    ["the limit of the text", text({ limit: 4 })],
  ])("the last row of %s is not lost where the host leaves it to the next page", async (_what, statement) => {
    const { page } = reading(statement === ALL ? 4 : 9);
    const ctx = { deadline: Date.now() + 5_000, signal: new AbortController().signal };
    const pumped = async (offset: number, maxBytes: number) => {
      const source = (await page(501, offset, statement)).source;
      return pumpPage(source, { maxRows: 501, maxBytes, batchMaxBytes: 1_048_576 }, ctx);
    };
    const all = await pumped(0, 1_048_576);
    expect(all).toMatchObject({ rows: { length: 4 }, end: "done", sourceEnd: { rowCount: 4 } });
    const first = await pumped(0, all.bytes - 1);
    expect([first.rows, first.end, first.sourceEnd?.rowCount]).toEqual([all.rows.slice(0, 3), "byte-limit", 4]);
    const next = await pumped(3, all.bytes - 1);
    expect([next.rows, next.end]).toEqual([all.rows.slice(3), "done"]);
  });

  test("documents deleted between two pages leave none out", async () => {
    const { model, read } = reading(2_000);
    await drain(await read(501));
    for (const id of upTo(0, 298)) model.entries.delete(String(id));
    expect((await drain(await read(5_000, 500))).ids).toEqual(upTo(500, 2_000));
  });

  test("a page that is not held is refused before a request", async () => {
    const { server, read } = reading(10);
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(server.requests).toEqual([]);
    await drain(await read(6));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
  });
});

describe("a part that is too large", () => {
  test("is asked for again with fewer documents, and the number grows again behind small answers", async () => {
    const { server, read } = reading(120, { holds: () => ({ t: "x".repeat(1_000) }), mostCharacters: 40_000 });
    expect((await drain(await read(60))).ids).toEqual(upTo(0, 60));
    // From the second answer on each has the last row of the one before it.
    expect(limits(server)).toEqual([60, 7, 15, 29, 12]);
  });

  test("because of one large document leaves no long run of small ones behind it", async () => {
    const holds = (id: string) => (id === "0" ? { t: "x".repeat(5 * 1_048_576) } : {});
    const { server, read } = reading(1_500, { holds });
    const { ids, rows } = await drain(await read());
    expect(ids).toEqual(upTo(0, 1_500));
    expect(String(rows[0]?.[2])).toHaveLength(5 * 1_048_576);
    expect(server.requests.length).toBeLessThan(20);
  });

  test("with one document alone ends the run with the way on", async () => {
    const { server, read } = reading(3, { holds: () => ({ t: "x".repeat(1_000) }), mostCharacters: 900 });
    await expect(read()).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "The documents here are larger than one answer may hold, 32 MiB or 1,000,000 values. Name the fields to read in include_fields, or leave large ones out with exclude_fields.",
    });
    expect(limits(server)).toEqual([997, 124, 15, 1]);
  });

  test("of a search that is read at once is asked for once", async () => {
    const { server, read } = reading(50, { mostCharacters: 900 });
    await expect(read(50, 0, text({ sort_by: "_rand():asc" }))).rejects.toMatchObject({ kind: "byte-budget-refusal" });
    expect(server.requests).toHaveLength(1);
  });
});

describe("the columns", () => {
  test("are those of the first part, and a later part adds its own", async () => {
    const { read } = reading(1_000, { holds: (id) => (Number(id) >= 997 ? { late: "x" } : {}) });
    const { names, rows } = await drain(await read());
    expect(names).toEqual(["id", "text", "late"]);
    expect([rows[0], rows[999]]).toEqual([
      ["0", "t"],
      ["999", "t", "x"],
    ]);
  });

  test("a value whose number a double would change goes with its text, under its row and column", async () => {
    const { read } = reading(4, {
      holds: (id) => ({ n: Number(id) % 2 === 1 ? [JSON.rawJSON("9007199254740993")] : 1 }),
    });
    const source = await read();
    expect((await drain(source)).rows[1]).toEqual(["1", "t", ["9007199254740993"]]);
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 2, text: "[9007199254740993]" },
      { row: 3, column: 2, text: "[9007199254740993]" },
    ]);
  });
});

describe("what there is to say", () => {
  const SAID = "600 documents match, and the server gives none behind the first 400";

  test("is said with the first part where the read is over then, and not again as it closes", async () => {
    const { model, page } = reading(600);
    model.cut = () => true;
    const { source, notices, found } = await page(1_000);
    expect(found).toBe(600);
    expect(notices).toEqual([
      "The server stopped this search after its time, so rows may be missing. Narrow it, or raise search_cutoff_ms.",
    ]);
    expect((await drain(source)).end).toEqual({});
  });

  test("is said as the page closes that comes to the end, once over all pages", async () => {
    const { model, page } = reading(600);
    model.most = 400;
    const first = await page(101);
    expect([first.notices, (await drain(first.source)).end]).toEqual([[], {}]);
    const second = await page(1_000, 100);
    const warned = [
      ...second.notices,
      ...((await drain(second.source)).end?.warnings ?? []).map((each) => each.message),
    ];
    expect(warned.map((each) => each.slice(0, SAID.length))).toEqual([SAID]);
  });
});

describe("the close", () => {
  test("before the end sends nothing more, and states no count", async () => {
    const { server, read } = reading(1_500);
    const source = await read();
    await pull(source, 1);
    expect(await source.close()).toEqual({});
    expect(server.requests).toHaveLength(1);
  });

  test("of a full page or a later one states no count", async () => {
    const { read } = reading(10);
    expect((await drain(await read(10))).end).toEqual({});
    expect((await drain(await read(5))).end).toEqual({});
    expect((await drain(await read(50, 5))).end).toEqual({});
  });

  test("while a request runs ends it, and the part before it is the one that is kept", async () => {
    const { server, read, run } = reading(2_000);
    const source = await read(1_500);
    await pull(source);
    const { promise, reject } = Promise.withResolvers<void>();
    server.gate = promise;
    run.signal.addEventListener("abort", () => reject(new Error("aborted")));
    const pulling = pull(source).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await source.close();
    expect(run.signal.aborted).toBe(true);
    expect(await pulling).toBe("aborted");
    server.gate = Promise.resolve();
    expect((await drain(await read(5, 997))).ids).toEqual(upTo(997, 1_002));
  });

  test("a later page that failed is told by its pull alone, and can be asked for again", async () => {
    const { server, read } = reading(3_000);
    await drain(await read(500));
    const source = await read(2_500, 500);
    await pull(source);
    server.gate = Promise.reject(new Error("broken"));
    await expect(pull(source)).rejects.toThrow("broken");
    const before = server.requests.length;
    expect(await source.close()).toEqual({});
    expect(server.requests).toHaveLength(before);
    server.gate = Promise.resolve();
    expect((await drain(await read(5, 500))).ids).toEqual(upTo(500, 505));
  });
});
