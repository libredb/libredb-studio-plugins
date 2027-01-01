/** The facets of a search as one table, and what is said of counts that are not all there. */
import { describe, expect, test } from "bun:test";
import { readFacets } from "../../src/facets";
import { readRequest, type SearchRequest } from "../../src/request";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { scripted } from "../helpers/scripted";

const request = (members: object = {}) =>
  readRequest(
    JSON.stringify({ search: { collection: "orders", q: "*", facet_by: "region,amount", ...members } }),
  ) as SearchRequest;

async function table(facets: unknown, more: object = {}) {
  const { send } = scripted({ search: { results: [{ found: 1, hits: [], facet_counts: facets, ...more }] } });
  const { result, notices } = await readFacets(send, request());
  const { rows } = await result.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
  return { rows, notices, rowCount: result.rowCount };
}
const counts = (...values: readonly unknown[]) => values.map((value, at) => ({ value, count: 10 - at }));

test.each(VERSIONS)("the captured facets of %s, the values first and then the figures", async (version) => {
  const { send } = capturedSend(version);
  const { result, notices } = await readFacets(send, request({ max_facet_values: 2 }));
  const { rows } = await result.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
  expect(result.columns.map(({ name }) => name)).toEqual(["facet", "value", "count", "min", "max", "sum", "avg"]);
  expect(rows.map(([facet, , count]) => [facet, count])).toEqual([
    ["region", 1_667],
    ["region", 1_667],
    ["amount", 50],
    ["amount", 50],
    ["amount", undefined],
  ]);
  expect(rows.at(-1)?.slice(3)).toEqual([0, 148.5, 371_250, 74.25]);
  expect(notices).toEqual([
    "2 of 3 values of region are shown. Raise max_facet_values, or look for some with facet_query.",
    "2 of 100 values of amount are shown. Raise max_facet_values, or look for some with facet_query.",
  ]);
  expect(result.rowCount).toBeUndefined();

  const text = '{"search": {"collection": "orders", "q": "nothing", "query_by": "name", "facet_by": "region"}}';
  const none = await readFacets(send, readRequest(text) as SearchRequest);
  expect(none.notices).toEqual(["The documents that match have no value of region."]);
});

describe("what is said", () => {
  test("nothing where every value is there, and the number of rows is stated", async () => {
    const { rows, notices, rowCount } = await table([
      { field_name: "a", counts: counts("x", "y"), sampled: false, stats: { total_values: 2 } },
    ]);
    expect([rows.length, notices, rowCount]).toEqual([2, [], 2]);
  });

  test("that counts are an estimate, and that the server stopped", async () => {
    const facet = { field_name: "a", counts: counts("x"), sampled: true, stats: { total_values: 1 } };
    const { notices, rowCount } = await table([facet], { search_cutoff: true });
    expect(notices).toEqual([
      "The server stopped this search after its time, so rows may be missing. Narrow it, or raise search_cutoff_ms.",
      "The counts of a are an estimate: the server counted a part of the documents.",
    ]);
    expect(rowCount).toBeUndefined();
  });

  test("the name of a facet short, and with what would be drawn as nothing written out", async () => {
    const { notices } = await table([{ field_name: `a\u202e${"b".repeat(100)}`, counts: [], stats: {} }]);
    expect(notices[0]).not.toContain("\u202e");
    expect(notices[0]?.length).toBeLessThan(130);
  });
});

test.each<[string, unknown]>([
  ["no facets", undefined],
  ["a facet without a name", [{ counts: [] }]],
  ["a facet without its counts", [{ field_name: "a" }]],
  ["a value without its count", [{ field_name: "a", counts: [{ value: "x" }] }]],
  ["a count without its value", [{ field_name: "a", counts: [{ count: 1 }] }]],
])("an answer with %s is none of Typesense", async (_what, facets) => {
  await expect(table(facets)).rejects.toMatchObject({ kind: "connection" });
});
