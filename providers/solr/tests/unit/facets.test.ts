/** A facet answer as one table. */
import { describe, expect, test } from "bun:test";
import type { ResultSource } from "@libredb/provider-sdk/calls";
import { type JsonObject, parseExact } from "../../src/answer";
import { facetsSource } from "../../src/facets";

async function table(source: ResultSource): Promise<Record<string, unknown>[]> {
  const { rows } = await source.next({ maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 });
  return rows.map((row) =>
    Object.fromEntries(source.columns.flatMap(({ name }, at) => (row[at] === undefined ? [] : [[name, row[at]]]))),
  );
}
const facets = (json: string) => facetsSource(parseExact(json) as JsonObject);
const names = (source: ResultSource) => source.columns.map(({ name }) => name);

test("terms, ranges, queries and statistics are rows of one table", async () => {
  const source = facets(
    '{"count":45,"max_price":2199.0,"cats":{"numBuckets":17,"buckets":[{"val":"book","count":10,"avg":7.5,"makers":{"buckets":[]}}],"missing":{"count":2},"allBuckets":{"count":9}},"cheap":{"count":12},"ranges":{"buckets":[{"val":0.0,"count":16}],"before":{"count":1},"after":{"count":3},"between":{"count":4}}}',
  );
  expect(names(source)).toEqual(["[facet]", "[part]", "count", "value", "val", "avg", "makers"]);
  expect(await table(source)).toEqual([
    { count: 45 },
    { "[facet]": "max_price", value: 2199 },
    { "[facet]": "cats", "[part]": "numBuckets", count: 17 },
    { "[facet]": "cats", val: "book", count: 10, avg: 7.5, makers: { buckets: [] } },
    { "[facet]": "cats", "[part]": "missing", count: 2 },
    { "[facet]": "cats", "[part]": "allBuckets", count: 9 },
    { "[facet]": "cheap", count: 12 },
    { "[facet]": "ranges", val: 0, count: 16 },
    { "[facet]": "ranges", "[part]": "before", count: 1 },
    { "[facet]": "ranges", "[part]": "after", count: 3 },
    { "[facet]": "ranges", "[part]": "between", count: 4 },
  ]);
});

test("an empty result is its count, and no facets is no row", async () => {
  expect(await table(facets('{"count":0}'))).toEqual([{ count: 0 }]);
  expect(await table(facets("{}"))).toEqual([]);
});

describe("what the package does not know is shown as it was sent", () => {
  test("a member, a bucket and a list of another shape", async () => {
    const source = facets(
      '{"a":{"buckets":[5,{"val":"x"}],"later":7,"other":{"n":1}},"b":[1,2],"c":null,"d":{"buckets":"none"},"heat":{"gridLevel":2,"counts_ints2D":[null,[0]]}}',
    );
    expect(await table(source)).toEqual([
      { "[facet]": "a", value: 5 },
      { "[facet]": "a", val: "x" },
      { "[facet]": "a", "[part]": "later", value: 7 },
      { "[facet]": "a", "[part]": "other", n: 1 },
      { "[facet]": "b", value: [1, 2] },
      { "[facet]": "c", value: null },
      { "[facet]": "d", buckets: "none" },
      { "[facet]": "heat", gridLevel: 2, counts_ints2D: [null, [0]] },
    ]);
  });

  test("a statistic named count, or like a column of the table", async () => {
    const source = facets('{"count":{"buckets":[{"val":"x","[facet]":1,"__proto__":2}]}}');
    expect(names(source)).toEqual(["[facet]", "[part]", "val", "[facet] (2)", "__proto__"]);
    const [row = {}] = await table(source);
    expect(Object.entries(row)).toEqual([
      ["[facet]", "count"],
      ["val", "x"],
      ["[facet] (2)", 1],
      ["__proto__", 2],
    ]);
  });
});

test("a long number keeps its digits, in a cell and in a nested facet", async () => {
  const source = facets(
    '{"m":9007199254740993,"a":{"buckets":[{"val":9007199254740993,"in":{"n":9007199254740993}}]}}',
  );
  expect(await table(source)).toEqual([
    { "[facet]": "m", value: "9007199254740993" },
    { "[facet]": "a", val: "9007199254740993", in: { n: "9007199254740993" } },
  ]);
  expect([...(source.jsonTexts ?? [])]).toEqual([{ row: 1, column: 4, text: '{"n":9007199254740993}' }]);
});

test("more than 1,000 columns are refused", () => {
  const wide = Object.fromEntries(Array.from({ length: 1_000 }, (_, at) => [`s${at}`, at]));
  expect(() => facetsSource({ a: { buckets: [wide] } })).toThrow("more than 1,000 different members");
});
