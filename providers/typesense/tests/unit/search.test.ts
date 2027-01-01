/** The body of a search and the check of its answer. */
import { describe, expect, test } from "bun:test";
import { readRequest, type SearchRequest } from "../../src/request";
import { bodyOf, ownFields, searchFor } from "../../src/search";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { scripted } from "../helpers/scripted";

const request = (members: object = {}): SearchRequest =>
  readRequest(JSON.stringify({ search: { collection: "books", q: "*", ...members } })) as SearchRequest;
const searches = (members: object, windows = [{ offset: 0, limit: 5 }]) =>
  JSON.parse(bodyOf(request(members), windows)).searches as Record<string, unknown>[];
const ADDED = {
  enable_highlight_v1: false,
  enable_analytics: false,
  remote_embedding_num_tries: 0,
};

test("a search goes out for each window, and never one that asks another service or counts as a user's", () => {
  const windows = [
    { offset: 0, limit: 250 },
    { offset: 249, limit: 3 },
  ];
  expect(searches({ query_by: "t", prefix: false }, windows)).toEqual(
    windows.map((window) => ({
      collection: "books",
      q: "*",
      query_by: "t",
      prefix: false,
      search_cutoff_ms: 15_000,
      ...ADDED,
      ...window,
    })),
  );
});

test("the text's own numbers go out with every digit", () => {
  const text =
    '{"search": {"collection": "b", "q": "*", "num_typos": 9007199254740993, "drop_tokens_threshold": 1.10}}';
  const body = bodyOf(readRequest(text) as SearchRequest, [{ offset: 0, limit: 1 }]);
  expect(body).toContain('"num_typos":9007199254740993,"drop_tokens_threshold":1.10');
});

test("curations are switched under the name of each version", () => {
  expect(searches({ enable_curations: false })[0]).toMatchObject({ enable_curations: false, enable_overrides: false });
  expect(searches({})[0]).not.toHaveProperty("enable_overrides");
});

test("facets are counted in every document", () => {
  expect(searches({ facet_by: "a" })[0]).toMatchObject({ facet_strategy: "exhaustive", max_facet_values: 100 });
});

describe("the id comes with the fields that are named", () => {
  test.each([
    ["title", "title,id"],
    [" title , year ", " title , year ,id"],
    ["title,*", "title,*,id"],
    ["$other(a, b),title", "$other(a, b),title,id"],
    ["title,", "title,,id"],
    ["ide", "ide,id"],
    ["id", "id"],
    ["title, id", "title, id"],
    ["*", "*"],
    ["", ""],
    ["$other(*)", "$other(*)"],
    ["$other(title, id)", "$other(title, id)"],
  ])("%j goes out as %j", (given, sent) => {
    expect(searches({ include_fields: given })[0]?.include_fields).toBe(sent);
  });

  test("and a reference's own fields are none of them", () => {
    expect(ownFields("$a(b, $c(d, e)), f, $g(h) as i, *")).toEqual(["f"]);
  });
});

describe("an answer", () => {
  const answering = (body: unknown, windows = [{ offset: 0, limit: 2 }]) =>
    searchFor(scripted({ search: body }).send, request(), windows);
  const hit = (id: string, more: object = {}) => ({ document: { id }, ...more });

  test("is its hits with what is said of each", async () => {
    const { found } = await answering({
      results: [{ found: 9, hits: [hit("a", { curated: true }), hit("b")], search_cutoff: true }],
    });
    expect(found).toMatchObject([
      {
        found: 9,
        cut: true,
        hits: [
          { document: { id: "a" }, curated: true },
          { document: { id: "b" }, curated: false },
        ],
      },
    ]);
  });

  test.each<[string, unknown]>([
    ["no results", {}],
    ["fewer results than searches", { results: [] }],
    [
      "more of them",
      {
        results: [
          { found: 0, hits: [] },
          { found: 0, hits: [] },
        ],
      },
    ],
    ["no hits", { results: [{ found: 1 }] }],
    ["no count", { results: [{ hits: [] }] }],
    ["more hits than were asked for", { results: [{ found: 3, hits: [hit("a"), hit("b"), hit("c")] }] }],
    ["a hit without a document", { results: [{ found: 1, hits: [{}] }] }],
    ["a hit that is none", { results: [{ found: 1, hits: [5] }] }],
  ])("with %s is none of Typesense", async (_what, body) => {
    await expect(answering(body)).rejects.toMatchObject({
      kind: "connection",
      message: "The server's answer is not one of Typesense. Check Host and Port.",
    });
  });

  test("names what to leave out where it is too large", async () => {
    const { send, requests } = scripted({ search: { results: [{ found: 0, hits: [], facet_counts: [] }] } });
    await searchFor(send, request(), [{ offset: 0, limit: 1 }], 4);
    await searchFor(send, request({ facet_by: "a" }), [{ offset: 0, limit: 0 }]);
    expect(requests.map(({ name, maxMib, remedy }) => [name, maxMib, remedy])).toEqual([
      ["books", 4, "Name the fields to read in include_fields, or leave large ones out with exclude_fields."],
      ["books", undefined, "Take fewer values with max_facet_values."],
    ]);
  });
});

test.each(VERSIONS)("the captured windows of %s", async (version) => {
  const { send } = capturedSend(version);
  const { found } = await searchFor(send, { ...request(), collection: "types" }, [
    { offset: 0, limit: 250 },
    { offset: 249, limit: 250 },
    { offset: 498, limit: 2 },
  ]);
  expect(found.map(({ hits, found: count }) => [hits.length, count])).toEqual([
    [2, 2],
    [0, 2],
    [0, 2],
  ]);
  const curated = (await searchFor(send, { ...request(), collection: "shop" }, [{ offset: 0, limit: 3 }])).found[0];
  expect(curated?.hits.map(({ document, curated: placed }) => [document.id, placed])).toEqual([
    ["3", true],
    ["18", false],
    ["17", false],
  ]);
  expect(curated?.found).toBe(19);
});
