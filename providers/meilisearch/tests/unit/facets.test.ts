/** The facets of a search as one table. */
import { describe, expect, test } from "bun:test";
import { readFacets } from "../../src/facets";
import { type ReadRequest, readRequest } from "../../src/request";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/served";

const request = (members: object) =>
  readRequest(JSON.stringify({ search: { index: "movies", ...members } })) as ReadRequest;
const table = async (facetDistribution: unknown, faceting: unknown = {}, facetStats?: unknown) => {
  const { send, bodies } = scripted({ search: { hits: [], facetDistribution, facetStats }, faceting });
  const { result, notices } = await readFacets(send, request({ facets: ["a", "b"] }));
  return { rows: await rowsOf({ results: [result] } as never), notices, bodies: bodies() };
};

test.each(VERSIONS)("of the captured answer of %s", async (version) => {
  const { send } = capturedSend(version);
  const { result, notices } = await readFacets(send, request({ facets: ["genre", "year"], filter: "year < 1953" }));
  expect(await rowsOf({ results: [result] } as never)).toEqual([
    { facet: "genre", value: "drama", count: 108 },
    // The index orders this facet by its counts, and the other by its values.
    { facet: "genre", value: "1990", count: 36 },
    { facet: "genre", value: "2000", count: 36 },
    { facet: "genre", value: "comedy", count: 36 },
    { facet: "year", value: "1950", count: 72 },
    { facet: "year", value: "1951", count: 72 },
    { facet: "year", value: "1952", count: 72 },
    { facet: "year", min: 1_950, max: 1_952 },
  ]);
  expect(notices).toEqual([]);
});

describe("the notices", () => {
  test("name a facet without a value", async () => {
    const { notices } = await table({ a: {}, "b\u202e": {}, c: { x: 1 } });
    expect(notices).toEqual(["No value among the matches: a, b\\u202e."]);
    const many = await table(Object.fromEntries(Array.from({ length: 12 }, (_, at) => [`f${at}`, {}])));
    expect(many.notices[0]).toEndWith("f9 and 2 more.");
  });

  test("name a facet with as many values as the index answers", async () => {
    const values = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`v${at}`, 1]));
    const full = await table({ a: values(3), b: values(2) }, { maxValuesPerFacet: 3 });
    expect(full.notices).toEqual(["This index answers at most 3 values of one facet, and there may be more: a."]);
    expect((await table({ a: values(100) }, NOT_ALLOWED())).notices[0]).toContain("at most 100 values");
    expect((await table({ a: values(99) }, NOT_ALLOWED())).notices).toEqual([]);
  });
});

test("the order by count is a facet's own, or that of all", async () => {
  const values = { x: 1, y: 3 };
  const first = async (sortFacetValuesBy: object) =>
    (await table({ a: values }, { maxValuesPerFacet: 9, sortFacetValuesBy })).rows[0]?.value;
  expect(await first({ "*": "count" })).toBe("y");
  expect(await first({ "*": "count", a: "alpha" })).toBe("x");
  expect(await first({ "*": "alpha", a: "count" })).toBe("y");
});

test("a request asks for no hit, and an answer without facets is none", async () => {
  expect((await table({ a: {} })).bodies[0]).toEqual({ facets: ["a", "b"], limit: 0 });
  for (const none of [undefined, [], { a: 5 }]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
    await expect(table(none)).rejects.toThrow("not one of Meilisearch");
  }
});
