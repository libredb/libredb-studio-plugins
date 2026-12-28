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
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import { Decimal128, Double, Long, ObjectId, Timestamp, UUID } from "mongodb";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MONGODB_FUNCTIONS } from "../../src/functions";
import { mongodbProviderImpl } from "../../src/provider";
import { serializeMongoDocument } from "../../src/values";
import { mongoDriver, mongoServerError, resetMongoDriver, standInDriver } from "../helpers/driver";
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
