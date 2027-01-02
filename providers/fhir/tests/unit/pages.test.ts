/**
 * A result read page by page, over a server that gives a few records for each request: that a request is sent for a pull
 * that needs it and for nothing else, and that a result goes on exactly where it stopped.
 */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { type PagedRead, pagedRead } from "../../src/pages";
import { createPositions } from "../../src/positions";
import { readerOf } from "../../src/reader";
import { readRequest } from "../../src/request";
import { createRuns } from "../../src/runs";
import { searchset } from "../helpers/bundles";
import { answerOf, described } from "../helpers/descriptions";

const ADDRESSES = { basePath: "/fhir", address: "http://fhir.test/fhir", stated: undefined };
const DESCRIPTION = described();
const ALL = "Patient";
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);

interface Options {
  /** The records of one answer at the most. */
  readonly most?: number;
  readonly weight?: number;
  /** What a record holds beside its id. */
  readonly holds?: (id: number) => object;
}

/** A search of `count` records, each answer with the place of the next one in its link. */
function reading(count: number, { most = 500, weight = 0, holds = () => ({}) }: Options = {}) {
  const requests: string[] = [];
  /** What the next request fails with, once. */
  const fails: Error[] = [];
  const send: Send = async ({ form, query }) => {
    requests.push(form ?? query ?? "");
    const failure = fails.pop();
    if (failure !== undefined) throw failure;
    const params = new URLSearchParams(form ?? query);
    const at = Number(params.get("at") ?? 0);
    const size = Math.min(most, Number(params.get("_count")));
    const entries = upTo(at, Math.min(count, at + size)).map((id) => ({
      resource: { resourceType: "Patient", id: String(id), ...holds(id) },
      search: { mode: "match" },
    }));
    const next = at + size < count ? `http://fhir.test/fhir?at=${at + size}&_count=${size}` : undefined;
    return answerOf(searchset({ entries, ...(next === undefined ? {} : { next }) }), weight);
  };
  const run = createRuns().start(undefined);
  const positions = createPositions();
  const page = (limit?: number, offset = 0, text = ALL): Promise<PagedRead> => {
    const request = readRequest(text, DESCRIPTION, ADDRESSES);
    return pagedRead({
      send,
      positions,
      run,
      text,
      page: limit === undefined ? { unlimited: true } : { limit, offset },
      start: () => readerOf(send, request, { addresses: ADDRESSES, quotes: (said) => said }),
    });
  };
  const read = async (...args: Parameters<typeof page>) => (await page(...args)).source;
  return { requests, fails, run, page, read };
}

const pull = (source: ResultSource, maxRows = 10_000, maxBytes = 64 * 1_048_576) =>
  source.next({ maxRows, maxBytes, measure: (row) => encodedRowBytes(row.map((cell) => cell ?? null)) });

/** Every row to the end, with the columns the batches added. */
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
  const at = names.indexOf("id");
  return { ids: rows.map((row) => Number(row[at])), names, rows, end: (await source.close()) ?? {} };
}

describe("a request is sent for a pull that needs it", () => {
  test("the first one, for the columns, and the next only once those rows are taken", async () => {
    const { requests, read } = reading(1_200);
    const source = await read(900);
    expect((await pull(source, 200)).rows).toHaveLength(200);
    expect((await pull(source)).rows).toHaveLength(300);
    expect(requests).toHaveLength(1);
    expect(await pull(source)).toMatchObject({ done: true, rows: { length: 400 } });
    expect(requests).toHaveLength(2);
  });

  test.each([
    [0, 1],
    [499, 1],
    [501, 2],
    [1_000, 2],
  ])("%d records are read to the end in %d requests, and their number is stated", async (count, asked) => {
    const { requests, read } = reading(count);
    const { ids, end } = await drain(await read());
    expect([ids, end.rowCount, requests.length]).toEqual([upTo(0, count), count, asked]);
  });

  test("the limit of the text is that of the whole result, over every page", async () => {
    const { read } = reading(100);
    const text = "Patient?_count=7";
    expect((await drain(await read(5, 0, text))).ids).toEqual(upTo(0, 5));
    expect((await drain(await read(5, 5, text))).ids).toEqual([5, 6]);
    expect((await drain(await read(50, 0, text))).end.rowCount).toBe(7);
  });
});

describe("a result goes on where it stopped", () => {
  test("the row past the page is held, and answered first by the next one", async () => {
    const { requests, read } = reading(1_100, { most: 501 });
    expect((await drain(await read(501))).ids).toEqual(upTo(0, 501));
    expect(requests).toHaveLength(1);
    const second = await read(501, 500);
    // The held row states the columns, so nothing was asked yet.
    expect(requests).toHaveLength(1);
    expect((await drain(second)).ids).toEqual(upTo(500, 1_001));
    expect((await drain(await read(501, 1_000))).ids).toEqual(upTo(1_000, 1_100));
  });

  test("a page cut by its bytes goes on inside the server's part, from memory", async () => {
    const { requests, read } = reading(30);
    const source = await read(20);
    await pull(source, 7);
    expect(await source.close()).toEqual({});
    expect((await drain(await read(5, 7))).ids).toEqual(upTo(7, 12));
    expect(requests).toHaveLength(1);
  });

  test.each([
    ["every record", ALL, 4],
    ["the limit of the text", "Patient?_count=4", 9],
  ])("the last row of %s is not lost where the host leaves it to the next page", async (_what, text, count) => {
    const { read } = reading(count);
    const ctx = { deadline: Date.now() + 5_000, signal: new AbortController().signal };
    const pumped = async (offset: number, maxBytes: number) =>
      pumpPage(await read(501, offset, text), { maxRows: 501, maxBytes, batchMaxBytes: 1_048_576 }, ctx);
    const all = await pumped(0, 1_048_576);
    expect(all).toMatchObject({ rows: { length: 4 }, end: "done", sourceEnd: { rowCount: 4 } });
    const first = await pumped(0, all.bytes - 1);
    expect([first.rows, first.end]).toEqual([all.rows.slice(0, 3), "byte-limit"]);
    const next = await pumped(3, all.bytes - 1);
    expect([next.rows, next.end]).toEqual([all.rows.slice(3), "done"]);
  });

  test("a page that is not held is refused before a request", async () => {
    const { requests, read } = reading(10);
    await expect(read(5, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(requests).toEqual([]);
    await drain(await read(6));
    // The same text from its start again replaces what was held of it.
    const again = await read(3);
    await expect(read(3, 5)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await again.close();
  });

  test("a part is found by each place in it and by the one right behind it, and by no other", () => {
    const positions = createPositions();
    const reader = readerOf(() => Promise.reject(new Error("asked")), readRequest(ALL, DESCRIPTION, ADDRESSES), {
      addresses: ADDRESSES,
      quotes: (said) => said,
    });
    const part = { statement: ALL, from: 10, rows: [{}, {}, {}], reader, weight: 0 };
    positions.keep(part);
    for (const offset of [10, 12, 13]) expect(positions.find(ALL, offset)).toBe(part);
    for (const offset of [0, 9, 14]) expect(() => positions.find(ALL, offset)).toThrow("can no longer be continued");
  });

  test("a later page that failed is asked for again from its first row", async () => {
    const { fails, read } = reading(100, { most: 10 });
    await drain(await read(10));
    fails.push(new Error("gone"));
    await expect(read(20, 10)).rejects.toThrow("gone");
    expect((await drain(await read(20, 10))).ids).toEqual(upTo(10, 30));
    const source = await read(20, 20);
    await pull(source, 5);
    await pull(source, 5);
    fails.push(new Error("gone"));
    await expect(pull(source)).rejects.toThrow("gone");
    await source.close();
    expect((await drain(await read(20, 20))).ids).toEqual(upTo(20, 40));
  });

  test("four results are held, the newest whatever its size", async () => {
    const texts = ["Patient?name=a", "Patient?name=b", "Patient?name=c", "Patient?name=d", "Patient?name=e"];
    const small = reading(100, { most: 10 });
    // oxlint-disable-next-line no-await-in-loop -- one result after another, as they are kept.
    for (const text of texts) await drain(await small.read(5, 0, text));
    await expect(small.read(5, 5, texts[0])).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect((await drain(await small.read(5, 5, texts[1]))).ids).toEqual(upTo(5, 10));
    const large = reading(100, { most: 10, weight: 9 * 1_048_576 });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    for (const text of texts.slice(0, 2)) await drain(await large.read(5, 0, text));
    await expect(large.read(5, 5, texts[0])).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect((await drain(await large.read(5, 5, texts[1]))).ids).toEqual(upTo(5, 10));
  });
});

describe("the columns", () => {
  test("are those of the first part, and a later part adds its own", async () => {
    const { read } = reading(20, { most: 10, holds: (id) => (id >= 10 ? { late: "x" } : {}) });
    const { names, rows } = await drain(await read());
    expect(names).toEqual(["resourceType", "id", "late"]);
    expect([rows[0], rows[19]]).toEqual([
      ["Patient", "0"],
      ["Patient", "19", "x"],
    ]);
  });

  test("a value whose number a double would change goes with its text, under its row and column", async () => {
    const { read } = reading(4, { most: 2, holds: (id) => ({ n: id % 2 === 1 ? [JSON.rawJSON("6.30")] : 1 }) });
    const source = await read();
    expect((await drain(source)).rows[1]).toEqual(["Patient", "1", ["6.30"]]);
    expect([...(source.jsonTexts ?? [])]).toEqual([
      { row: 1, column: 2, text: "[6.30]" },
      { row: 3, column: 2, text: "[6.30]" },
    ]);
  });
});

describe("what there is to say", () => {
  const SEVERAL = expect.stringContaining("more than one answer");

  test("is said with the first part where the read is over then, and not again as it closes", async () => {
    const { page } = reading(0);
    const { source, notices } = await page(100);
    expect(notices).toEqual(["No record matches, or this sign-in may not see those that do."]);
    expect((await drain(source)).end).toEqual({ rowCount: 0 });
  });

  test("is said as the page closes in which it came up, once over all pages", async () => {
    const { page } = reading(40, { most: 10 });
    const first = await page(20);
    expect([first.notices, (await drain(first.source)).end.warnings]).toEqual([[], [{ message: SEVERAL }]]);
    const second = await page(20, 20);
    expect([second.notices, (await drain(second.source)).end.warnings]).toEqual([[], undefined]);
  });
});

describe("the close", () => {
  test("before the end sends nothing more, and states no count", async () => {
    const { requests, run, read } = reading(1_500);
    const source = await read();
    await pull(source, 1);
    expect(await source.close()).toEqual({});
    expect(requests).toHaveLength(1);
    expect(run.signal.aborted).toBe(true);
  });

  test("of a full page or a later one states no count", async () => {
    const { read } = reading(10);
    expect((await drain(await read(10))).end).toEqual({});
    expect((await drain(await read(5))).end).toEqual({});
    expect((await drain(await read(50, 5))).end).toEqual({});
  });
});
