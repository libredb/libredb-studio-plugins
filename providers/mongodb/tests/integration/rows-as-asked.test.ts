/**
 * A command read through a cursor (`find`, `aggregate`) is answered after its first documents, and the others are read
 * as their rows are asked for: the package's served record over the driver stand-in, its answer pumped by the SDK's own
 * pump, as Studio pumps it. The stand-in counts the documents the package took from each cursor;
 * `tests/live/mongodb-large-result-live.ts` holds what a result takes of memory, on a real server.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  ROW_MAX_PARTS,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import { BSON, Decimal128, Double, Long, MinKey, ObjectId, Timestamp, UUID } from "mongodb";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MONGODB_FUNCTIONS } from "../../src/functions";
import { mongodbProviderImpl } from "../../src/provider";
import { serializeMongoDocument } from "../../src/values";
import { bsonDocumentBytes, mongoDriver, mongoServerError, resetMongoDriver, standInDriver } from "../helpers/driver";
import { EDITOR, openContext, refusalOf, rejection } from "../helpers/served";

type Doc = Record<string, unknown>;

const FIND = JSON.stringify({ collection: "things", operation: "find", options: { limit: 100_000 } });
const AGGREGATE = JSON.stringify({ collection: "things", operation: "aggregate", pipeline: [{ $match: {} }] });

/** Of documents with it, a few hundred are read at once. */
const BODY = "x".repeat(1_000);
const numbered = (count: number): Doc[] => Array.from({ length: count }, (_, n) => ({ n, body: BODY }));

function call(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: new AbortController().signal,
    env: envReader([], () => undefined),
  };
}

/** The answer to `statement`, sent with the page Studio asks for where a person sets none, over a session of its own. */
async function answerTo(statement: string): Promise<ExecuteAnswer> {
  const record = serve(defineProvider(manifest, mongodbProviderImpl({ driver: standInDriver }), MONGODB_FUNCTIONS));
  const { handle } = await record.open(openContext({ host: "localhost", database: "testdb" }, EDITOR, call()));
  return record.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, call());
}

function sourceOf(answer: ExecuteAnswer): ResultSource {
  expect(answer.results).toHaveLength(1);
  return answer.results[0] as ResultSource;
}

/** One page of `answer` as Studio's host pumps one of a session that applied no page: every row that fits. */
function pumped(answer: ExecuteAnswer): Promise<Page> {
  expect(answer.pageApplied).toBe(false);
  const limits = { maxRows: Number.MAX_SAFE_INTEGER, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES };
  return pumpPage(sourceOf(answer), limits, call());
}

const pullOf = (maxRows: number): BatchLimit => ({ maxRows, maxBytes: PAGE_MAX_BYTES, measure: encodedRowBytes });
const namesOf = (columns: readonly { readonly name: string }[] = []): string[] => columns.map(({ name }) => name);

/** The rows of `page` as records under the columns of `answer` and the ones they brought, without the absent cells. */
function records(answer: ExecuteAnswer, page: Page): Doc[] {
  const names = [...namesOf(sourceOf(answer).columns), ...namesOf(page.newColumns)];
  return page.rows.map((row) =>
    Object.fromEntries(row.flatMap((cell, at) => (cell === undefined ? [] : [[names[at], cell]]))),
  );
}

const cursor = () => mongoDriver.cursors.at(-1)!;

beforeEach(() => {
  resetMongoDriver();
});

describe.each([
  ["find", FIND],
  ["aggregate", AGGREGATE],
])("%s", (_, statement) => {
  test("is answered after its first documents, and the others are read as they are asked for", async () => {
    mongoDriver.collectionData = numbered(5_000);
    const source = sourceOf(await answerTo(statement));
    const first = cursor().pulled;
    expect(first).toBeGreaterThan(200);
    expect(first).toBeLessThan(300);
    expect(cursor()).toMatchObject({ closes: 0, options: { raw: true } });
    expect(source.rowCount).toBeUndefined();

    expect((await source.next(pullOf(first))).rows).toHaveLength(first);
    expect(cursor().pulled).toBe(first);
    expect((await source.next(pullOf(1))).rows).toEqual([[first, BODY]]);
    expect(cursor().pulled).toBeLessThan(600);

    await source.close();
    expect(cursor()).toMatchObject({ closes: 1 });
    expect(cursor().pulled).toBeLessThan(600);
  });

  test("answers every document it names, whatever page it is sent with, and counts them at its end", async () => {
    mongoDriver.collectionData = numbered(5_000);
    const page = await pumped(await answerTo(statement));
    expect(page.rows.map(([n]) => n)).toEqual(Array.from({ length: 5_000 }, (_, n) => n));
    expect(page).toMatchObject({ end: "done", sourceEnd: { rowCount: 5_000 } });
    expect(cursor()).toMatchObject({ pulled: 5_000, closes: 1 });
  });

  test("is read no further than the bytes of a page, and says no count then", async () => {
    const document = { body: "x".repeat(65_536) };
    mongoDriver.collectionData = Array.from({ length: 5_000 }, () => document);
    const page = await pumped(await answerTo(statement));
    const fitting = Math.floor(PAGE_MAX_BYTES / encodedRowBytes([document.body]));
    expect(page.end).toBe("byte-limit");
    expect(page.rows).toHaveLength(fitting);
    expect(page.sourceEnd).toEqual({});
    expect(cursor().pulled).toBeLessThan(fitting + 10);
    expect(cursor().closes).toBe(1);
  });

  test("a small result is answered whole, with its count, its cursor closed before", async () => {
    mongoDriver.collectionData = numbered(100);
    const answer = await answerTo(statement);
    expect(cursor()).toMatchObject({ pulled: 100, closes: 1 });
    expect(sourceOf(answer)).toMatchObject({ rowCount: 100, sparseRows: true });
    expect((await pumped(answer)).rows).toHaveLength(100);
  });

  test("a failure among its first documents is the command's, and its cursor is closed", async () => {
    mongoDriver.collectionData = numbered(5_000);
    mongoDriver.failsAt = { documents: 40, error: mongoServerError(50, "operation exceeded time limit") };
    const error = await rejection(answerTo(statement));
    expect(refusalOf(error)).toMatchObject({ kind: "database", message: "operation exceeded time limit" });
    expect(cursor()).toMatchObject({ pulled: 40, closes: 1 });
  });

  test("a failure after them is told by the read that meets it, in the same words", async () => {
    mongoDriver.collectionData = numbered(5_000);
    mongoDriver.failsAt = { documents: 1_000, error: mongoServerError(50, "operation exceeded time limit") };
    const error = await rejection(pumped(await answerTo(statement)));
    expect(refusalOf(error)).toMatchObject({ kind: "database", message: "operation exceeded time limit" });
    expect(cursor()).toMatchObject({ pulled: 1_000, closes: 1 });
  });
});

describe("the columns of a result whose documents do not share their keys", () => {
  test("are the keys of its first documents, and a later document adds its own", async () => {
    const documents: Doc[] = numbered(3_000);
    documents[1_000] = { n: 1_000, late: "é", "": "blank" };
    documents[2_000] = { "(No column name)": 1, last: null, n: 2_000 };
    mongoDriver.collectionData = documents;
    const answer = await answerTo(AGGREGATE);
    const page = await pumped(answer);

    expect(namesOf(sourceOf(answer).columns)).toEqual(["n", "body"]);
    // A name a column has already is not given to another one.
    expect(namesOf(page.newColumns)).toEqual(["late", "(No column name)", "(No column name) (2)", "last"]);
    const [first, before, between, last] = [0, 999, 1_999, 2_999].map((at) => page.rows[at]?.length);
    expect([first, last]).toEqual([2, 6]);
    expect([before, between].every((width) => width === 2 || width === 4 || width === 6)).toBe(true);
    const seen = records(answer, page);
    expect(seen[1_000]).toEqual({ n: 1_000, late: "é", "(No column name)": "blank" });
    expect(seen[2_000]).toEqual({ n: 2_000, "(No column name) (2)": 1, last: null });
    documents.splice(2_000, 1);
    documents.splice(1_000, 1);
    seen.splice(2_000, 1);
    seen.splice(1_000, 1);
    expect(seen).toEqual(documents);
  });

  test("a document of many keys of its own keeps the rows held at once few, for each has a place for every key", async () => {
    mongoDriver.collectionData = Array.from({ length: 100 }, (_, n) =>
      Object.fromEntries(Array.from({ length: 200 }, (_, key) => [`${n}-${key}`, 1])),
    );
    const answer = await answerTo(AGGREGATE);
    expect(cursor().pulled).toBeLessThan(20);
    expect(records(answer, await pumped(answer))).toEqual(mongoDriver.collectionData);
  }, 30_000);

  test("a later part ends as soon as its rows have many places for the keys that they bring", async () => {
    const own = (n: number): Doc => Object.fromEntries(Array.from({ length: 200 }, (_, key) => [`${n}-${key}`, 1]));
    mongoDriver.collectionData = [...numbered(260), ...Array.from({ length: 60 }, (_, n) => own(n))];
    const source = sourceOf(await answerTo(AGGREGATE));
    const parts: { rows: number; places: number }[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source answers one part after another.
      const { rows, ...batch } = await source.next({ ...pullOf(10_000), measure: () => 1 });
      parts.push({ rows: rows.length, places: rows.reduce((sum, row) => sum + row.length, 0) });
      done = batch.done;
    }
    await source.close();
    expect(parts.reduce((sum, { rows }) => sum + rows, 0)).toBe(320);
    // Eight bytes a place, and 256 KiB of them, passed by the last row alone.
    for (const { places, rows } of parts) expect(places - places / Math.max(rows, 1)).toBeLessThan(262_144 / 8);
  });

  test.each([10, 3_000])("a key every object inherits is absent from a document without it, of %d", async (count) => {
    const documents: Doc[] = numbered(count);
    documents[1] = { constructor: "mine", toString: 1 };
    mongoDriver.collectionData = documents;
    const answer = await answerTo(AGGREGATE);
    expect(records(answer, await pumped(answer))).toEqual(documents);
  });

  test("documents without a field are rows without a cell", async () => {
    mongoDriver.collectionData = Array.from({ length: 25_000 }, () => ({}));
    const answer = await answerTo(AGGREGATE);
    expect(sourceOf(answer).columns).toEqual([]);
    expect(cursor().pulled).toBe(10_000);
    const page = await pumped(answer);
    expect(page.rows).toEqual(Array.from({ length: 25_000 }, () => []));
    expect(page.newColumns).toBeUndefined();
  });
});

test("a value of every kind is answered in a large result as in a small one", async () => {
  const kinds: Doc[] = [
    { _id: new ObjectId(), at: new Date(1_700_000_000_000), "": "blank" },
    { big: Long.fromString("9007199254740993"), exact: Decimal128.fromString("1.10"), uuid: new UUID() },
    { stamp: new Timestamp({ t: 7, i: 1 }), nested: { $: "tag", v: [null, true, { deep: -1.5 }] }, empty: null },
    { text: '\u0001 \u0002 \ud800 é \u{1F600} "\\', nan: new Double(Number.NaN), infinite: -Infinity, list: [] },
    { binary: Buffer.from([1, 2, 3]), large: "é".repeat(400_000) },
  ];
  mongoDriver.collectionData = kinds;
  const small = await answerTo(AGGREGATE);
  const expected = records(small, await pumped(small));
  expect(expected).toHaveLength(kinds.length);

  mongoDriver.collectionData = [...numbered(3_000), ...kinds];
  const large = await answerTo(AGGREGATE);
  const page = await pumped(large);
  expect(records(large, page).slice(3_000)).toEqual(expected);
  expect(expected[1]).toEqual(serializeMongoDocument(kinds[1]!));
});

test("a reference whose collection name holds a dot is answered with that name whole", async () => {
  mongoDriver.collectionData = [{ author: { $ref: "blog.people", $id: 7 } }];
  const answer = await answerTo(FIND);
  expect(records(answer, await pumped(answer))).toEqual([{ author: '{"$ref":"blog.people","$id":7}' }]);
});

test("a field named `__proto__` is shown as any other, in a small result and in a large one", async () => {
  const documents = ['{"_id":1,"of":{"__proto__":{"a":1},"b":[{"__proto__":2}]}}', '{"_id":2,"__proto__":{"c":3}}'].map(
    (text) => JSON.parse(text) as Doc,
  );
  for (const collection of [documents, [...documents, ...numbered(3_000)]]) {
    mongoDriver.collectionData = collection;
    // oxlint-disable-next-line no-await-in-loop -- one result after the other.
    const answer = await answerTo(FIND);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const page = await pumped(answer);
    const at = namesOf(sourceOf(answer).columns).indexOf("__proto__");
    expect(JSON.stringify(page.rows[0]![1])).toBe('{"__proto__":{"a":1},"b":[{"__proto__":2}]}');
    expect(JSON.stringify(page.rows[1]![at])).toBe('{"c":3}');
  }
});

describe("a document of very many items", () => {
  const FIND_ONE = JSON.stringify({ collection: "things", operation: "findOne" });
  /** A list of `count` items. */
  const listOf = (count: number): unknown[] => Array.from({ length: count }, (_, n) => n % 10);
  const heavy = (n: number): Doc => ({ n, list: listOf(ROW_MAX_PARTS), of: { a: "é" }, text: "t", none: null });
  const asText = (document: Doc): Doc => ({
    ...document,
    list: JSON.stringify(document.list),
    of: JSON.stringify(document.of),
  });

  test("shows its lists and documents as their text, and the result says in which columns", async () => {
    const small: Doc = { n: 0, list: [1, 2], of: { a: 1 } };
    mongoDriver.collectionData = [small, heavy(1), small, heavy(3)];
    const answer = await answerTo(FIND);
    const page = await pumped(answer);
    expect(records(answer, page)).toEqual([small, asText(heavy(1)), small, asText(heavy(3))]);
    expect(page.sourceEnd).toEqual({ rowCount: 4, warnings: [staysTextWarning(["list", "of"])] });
  });

  test("shows them as values up to the bound, with no warning", async () => {
    const document: Doc = { list: listOf(ROW_MAX_PARTS), text: BODY };
    mongoDriver.collectionData = [document];
    const answer = await answerTo(FIND);
    const page = await pumped(answer);
    expect(records(answer, page)).toEqual([document]);
    expect(page.sourceEnd).toEqual({ rowCount: 1 });
  });

  test("is shown so by a findOne too", async () => {
    mongoDriver.collectionData = [heavy(1)];
    const answer = await answerTo(FIND_ONE);
    const page = await pumped(answer);
    expect(records(answer, page)).toEqual([asText(heavy(1))]);
    expect(page.sourceEnd).toEqual({ rowCount: 1, warnings: [staysTextWarning(["list", "of"])] });
  });

  test("names the columns as they are shown, one of an empty key and one that came late among them", async () => {
    const list = listOf(ROW_MAX_PARTS + 1);
    mongoDriver.collectionData = [{ "(No column name)": 1, "": list }, ...numbered(1_000), { late: list }];
    const answer = await answerTo(FIND);
    const page = await pumped(answer);
    const text = JSON.stringify(list);
    expect(namesOf(sourceOf(answer).columns)).toEqual(["(No column name)", "(No column name) (2)"]);
    expect(page.rows[0]).toEqual([1, text]);
    expect(page.rows.at(-1)).toEqual([undefined, undefined, undefined, undefined, text]);
    expect(page.sourceEnd?.warnings).toEqual([staysTextWarning(["(No column name) (2)", "late"])]);
  });

  test("is counted with the others of a part, which holds no more items than one may have", async () => {
    // Each counts for 74,000: V8 holds a list of 1,517 places for a key of 1000.
    mongoDriver.collectionData = Array.from({ length: 20 }, () => ({
      of: Array.from({ length: 2_000 }, () => ({ 1000: 1 })),
    }));
    const source = sourceOf(await answerTo(FIND));
    const parts: number[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source answers one part after another.
      const batch = await source.next(pullOf(1_000));
      parts.push(batch.rows.length);
      done = batch.done;
    }
    await source.close();
    expect(parts.slice(0, 3)).toEqual([1, 3, 3]);
    expect(Math.max(...parts)).toBe(3);
    expect(parts.reduce((sum, count) => sum + count)).toBe(20);
  });

  test.each([
    [1_771, 1],
    [1_772, undefined],
  ])("is answered whole while the result has no more than 65,536 of them: %d such keys", async (count, rowCount) => {
    // The first is 65,527 items.
    mongoDriver.collectionData = [{ of: Array.from({ length: count }, () => ({ 1000: 1 })) }];
    const answer = await answerTo(FIND);
    expect(sourceOf(answer).rowCount).toBe(rowCount);
    expect(records(answer, await pumped(answer))).toEqual(mongoDriver.collectionData);
  });

  test("whose text is longer than a page ends the page before it, and is not shown cut", async () => {
    const keys = Array.from({ length: 1_500_000 }, () => new MinKey());
    mongoDriver.collectionData = [
      { n: 1, keys: [] },
      { n: 2, keys },
    ];
    const source = sourceOf(await answerTo(FIND));
    expect((await source.next(pullOf(1))).rows).toEqual([[1, []]]);
    const { rows } = await source.next(pullOf(1));
    expect(encodedRowBytes(rows[0]!)).toBeGreaterThan(PAGE_MAX_BYTES);
    await source.close();
  });
});

describe("the documents that wait", () => {
  test("are bytes: one of the first that cannot be read fails the read that answers it, in the driver's words", async () => {
    const broken = BSON.serialize({ n: 1, body: "a?c" });
    broken[broken.indexOf("?".charCodeAt(0))] = 0xff;
    mongoDriver.collectionData = [bsonDocumentBytes(broken), ...numbered(5_000)];
    const source = sourceOf(await answerTo(FIND));
    expect(namesOf(source.columns)).toEqual(["n", "body"]);
    const error = await rejection(source.next(pullOf(1)));
    expect(refusalOf(error)).toMatchObject({ message: "Invalid UTF-8 string in BSON document" });
    await source.close();
    expect(cursor().closes).toBe(1);
  });

  test("are answered about 256 KiB at a time, and one that is larger alone", async () => {
    const large = { body: "x".repeat(300_000) };
    const part = { body: "x".repeat(100_000) };
    mongoDriver.collectionData = [part, large, part, part, part, part, large, large];
    const source = sourceOf(await answerTo(FIND));
    const parts: number[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source answers one part after another.
      const batch = await source.next(pullOf(1_000));
      parts.push(batch.rows.length);
      done = batch.done;
    }
    await source.close();
    expect(parts).toEqual([1, 1, 3, 1, 1, 1, 0]);
  });
});
