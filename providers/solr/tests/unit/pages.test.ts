/** A read page by page over a collection that counts what it is asked for. */
import { describe, expect, test } from "bun:test";
import type { ResultSource } from "@libredb/provider-sdk/calls";
import { SolrError } from "../../src/errors";
import { pagedRead } from "../../src/pages";
import { createPositions, type Positions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { numbered, type PagedCollection, pagedCollection } from "../helpers/paged-collection";

const TEXT = '{"query":{"collection":"products"}}';
const BODY = { query: "*:*" };
const all = { maxRows: 100_000, maxBytes: 100_000_000, measure: () => 1 };

interface Reading {
  readonly positions?: Positions;
  readonly body?: Record<string, unknown>;
  readonly page?: { limit: number; offset: number } | { unlimited: true };
  readonly run?: ReturnType<ReturnType<typeof createRuns>["start"]>;
}
const start = ({ send }: PagedCollection, { positions, body, page, run }: Reading = {}) =>
  pagedRead({
    send,
    positions: positions ?? createPositions(),
    run: run ?? createRuns().start(undefined),
    request: { collection: "products", body: { ...BODY, ...body }, text: TEXT },
    page: (page ?? { limit: 501, offset: 0 }) as never,
  });

async function drain(source: ResultSource): Promise<readonly (readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a source answers one pull at a time.
    const batch = await source.next(all);
    rows.push(...batch.rows);
    if (batch.done) return rows;
  }
}
const ids = (rows: readonly (readonly unknown[])[]) => rows.map(([id]) => id);
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => String(from + at));

test("a page is asked for in parts of 500, each only when a pull needs it", async () => {
  const collection = pagedCollection(numbered(1_200));
  const source = await start(collection);
  expect(collection.requests.map(({ route }) => route)).toEqual(["uniqueKey", "select"]);
  expect(collection.searches).toEqual([
    { query: "*:*", sort: "score desc,id asc", limit: 500, params: { cursorMark: "*" } },
  ]);
  expect(ids(await drain(source))).toEqual(range(0, 501));
  expect(collection.searches[1]).toMatchObject({ limit: 1, params: { cursorMark: "500" } });
  expect(await source.close()).toEqual({});
});

test("the next page goes on from the mark, and asks for no key", async () => {
  const collection = pagedCollection(numbered(1_200));
  const positions = createPositions();
  const first = await start(collection, { positions, page: { limit: 501, offset: 0 } });
  await drain(first);
  await first.close();
  const asked = collection.requests.length;
  const second = await start(collection, { positions, page: { limit: 501, offset: 500 } });
  // The row past the first page was held, and is answered before anything is asked for.
  expect(collection.requests).toHaveLength(asked);
  expect(ids(await drain(second))).toEqual(range(500, 1_001));
  expect(collection.requests.slice(asked).map(({ route }) => route)).toEqual(["select"]);
  await second.close();
  const third = await start(collection, { positions, page: { limit: 501, offset: 1_000 } });
  expect(ids(await drain(third))).toEqual(range(1_000, 1_200));
  expect(await third.close()).toEqual({});
});

test("the end is the mark that was sent, and a whole result states its count", async () => {
  const collection = pagedCollection(numbered(3));
  const source = await start(collection);
  expect(ids(await drain(source))).toEqual(range(0, 3));
  expect(await source.close()).toEqual({ rowCount: 3 });
  expect(collection.searches).toHaveLength(2);
});

test("an empty collection is no row", async () => {
  const source = await start(pagedCollection([]));
  expect(await drain(source)).toEqual([]);
  expect(await source.close()).toEqual({ rowCount: 0 });
});

test("a page without a limit reads to the end, 500 at a time", async () => {
  const collection = pagedCollection(numbered(1_100));
  const source = await start(collection, { page: { unlimited: true } });
  expect(await drain(source)).toHaveLength(1_100);
  expect(collection.searches.map(({ limit }) => limit)).toEqual([500, 500, 500, 500]);
  expect(await source.close()).toEqual({ rowCount: 1_100 });
});

test("the sort of the request goes before the key, and its parameters stay", async () => {
  const collection = pagedCollection(numbered(1), { uniqueKey: "sku" });
  await start(collection, { body: { sort: "price asc", params: { df: "name" } } });
  expect(collection.searches[0]).toMatchObject({ sort: "price asc,sku asc", params: { df: "name", cursorMark: "*" } });
});

test("a field a later part brings is a new column", async () => {
  const source = await start(pagedCollection(numbered(501, (at) => (at === 500 ? { late: 1 } : {}))));
  expect(source.columns.map(({ name }) => name)).toEqual(["id"]);
  const brought: string[] = [];
  let done = false;
  while (!done) {
    // oxlint-disable-next-line no-await-in-loop -- a source answers one pull at a time.
    const batch = await source.next(all);
    brought.push(...(batch.newColumns ?? []).map(({ name }) => name));
    done = batch.done;
  }
  expect(brought).toEqual(["late"]);
});

describe("a partial answer", () => {
  test("is no whole result: its documents are shown, with the reason, and it is not gone on from", async () => {
    for (const [found, moves] of [
      [0, false],
      [2, false],
      [2, true],
    ] as const) {
      const collection = pagedCollection(numbered(10));
      const positions = createPositions();
      collection.partial = found;
      collection.partialMoves = moves;
      // oxlint-disable-next-line no-await-in-loop -- one read after the other, so a failure names its case.
      const source = await start(collection, { positions });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await drain(source)).toHaveLength(found);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await source.close()).toEqual({
        warnings: [
          {
            message:
              "The answer is partial: the server stopped the search at its time limit, or a shard did not answer.",
          },
        ],
      });
      expect(collection.searches).toHaveLength(1);
      expect(() => positions.find(TEXT, found)).toThrow();
    }
  });
});

describe("a unique key that cannot be read", () => {
  test.each([500, 403])("with %d asks for a limit", async (status) => {
    const error = await start(pagedCollection([], { uniqueKey: status })).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SolrError);
    expect(error).toMatchObject({
      kind: "query",
      message:
        'This collection cannot be read page by page, because its unique key could not be read. Write a limit, such as "limit": 100.',
    });
  });

  test("of a collection that is not there says so", async () => {
    await expect(start(pagedCollection([], { uniqueKey: 404 }))).rejects.toThrow("no collection, alias or core named");
  });
});

test.each([
  ["no mark", { response: { docs: [] } }],
  ["a new mark behind no document", { response: { docs: [] }, nextCursorMark: "x" }],
  ["no documents", { nextCursorMark: "*" }],
  ["more documents than were asked for", { response: { docs: numbered(501) }, nextCursorMark: "x" }],
  ["a document that is none", { response: { docs: [1] }, nextCursorMark: "x" }],
])("an answer with %s is not Solr's", async (_what, body) => {
  const { answered } = await import("../helpers/scripted");
  const send = async ({ route }: { readonly route: string }) =>
    answered(route === "uniqueKey" ? { uniqueKey: "id" } : body);
  await expect(start({ send } as never)).rejects.toThrow("The answer is not one of Solr.");
});

describe("a close", () => {
  test("before the first pull keeps the page for the next one", async () => {
    const collection = pagedCollection(numbered(600));
    const positions = createPositions();
    await (await start(collection, { positions })).close();
    expect(positions.find(TEXT, 0).docs).toHaveLength(500);
  });

  test("during a request ends it, and keeps the position before it", async () => {
    const run = createRuns().start("r");
    const collection = pagedCollection(numbered(1_200), { signal: run.signal });
    const positions = createPositions();
    const source = await start(collection, { positions, run });
    await source.next({ ...all, maxRows: 500 });
    collection.gate = new Promise(() => undefined);
    const pull = source.next(all).catch((error: unknown) => error);
    await source.close();
    expect(await pull).toBeInstanceOf(Error);
    expect(positions.find(TEXT, 500)).toMatchObject({ from: 0, next: "500" });
  });

  test("after a later page failed keeps the page that led to it", async () => {
    const collection = pagedCollection(numbered(1_600));
    const positions = createPositions();
    const first = await start(collection, { positions, page: { limit: 500, offset: 0 } });
    await drain(first);
    await first.close();
    const second = await start(collection, { positions, page: { limit: 600, offset: 500 } });
    collection.gate = Promise.reject(new SolrError("database", "broken"));
    await expect(drain(second)).rejects.toThrow("broken");
    await second.close();
    expect(positions.find(TEXT, 500)).toMatchObject({ from: 0, next: "500" });
  });
});

describe("highlighting", () => {
  const highlighting = ({ id }: Readonly<Record<string, unknown>>) => ({ name: [`<em>${String(id)}</em>`] });

  test("is the last column, joined by the key", async () => {
    const source = await start(pagedCollection(numbered(2), { highlighting }));
    expect(source.columns.map(({ name }) => name)).toEqual(["id", "[highlighting]"]);
    expect(await drain(source)).toEqual([
      ["0", { name: ["<em>0</em>"] }],
      ["1", { name: ["<em>1</em>"] }],
    ]);
  });

  test("of documents without their key says which field to name", async () => {
    const source = await start(pagedCollection([{ name: "x" }], { highlighting }));
    expect(await drain(source)).toEqual([["x", undefined]]);
    expect(await source.close()).toEqual({
      rowCount: 1,
      warnings: [{ message: "Highlighting is joined by id: name it in fields too." }],
    });
  });

  test("of a page that is gone on from is held with it", async () => {
    const collection = pagedCollection(numbered(10), { highlighting });
    const positions = createPositions();
    const first = await start(collection, { positions, page: { limit: 10, offset: 0 } });
    await first.next({ ...all, maxRows: 5 });
    await first.close();
    const second = await start(collection, { positions, page: { limit: 2, offset: 4 } });
    expect(await drain(second)).toEqual([
      ["4", { name: ["<em>4</em>"] }],
      ["5", { name: ["<em>5</em>"] }],
    ]);
  });
});

test("a long number keeps its digits and names its row", async () => {
  const send = async ({ route }: { readonly route: string }) => ({
    ...(await import("../helpers/scripted")).answered(
      route === "uniqueKey" ? { uniqueKey: "id" } : { response: { docs: [] }, nextCursorMark: "*" },
    ),
    ...(route === "select"
      ? {
          body: (await import("../../src/answer")).parseExact(
            '{"response":{"docs":[{"id":"a"},{"id":"b","n":9007199254740993,"in":{"n":9007199254740993}}]},"nextCursorMark":"*"}',
          ),
        }
      : {}),
  });
  const source = await start({ send } as never);
  expect(await drain(source)).toEqual([
    ["a", undefined, undefined],
    ["b", "9007199254740993", { n: "9007199254740993" }],
  ]);
  expect([...(source.jsonTexts ?? [])]).toEqual([{ row: 1, column: 2, text: '{"n":9007199254740993}' }]);
});
