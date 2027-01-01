/** The editor's text as a search: what is refused before anything is sent, and what the package adds to what is. */
import { describe, expect, test } from "bun:test";
import { HIT_MEMBERS, TYPESENSE_OPERATIONS } from "../../src/operations";
import { type AtOnce, readRequest, type SearchRequest } from "../../src/request";

const textOf = (members: object): string => JSON.stringify({ search: { collection: "books", q: "*", ...members } });
const read = (members: object): SearchRequest => {
  const request = readRequest(textOf(members));
  if ("refusal" in request) throw new Error(request.refusal);
  return request;
};
function refusal(text: string): string {
  const request = readRequest(text);
  if (!("refusal" in request)) throw new Error("nothing was refused");
  expect(request.refusal).toEndWith(" Nothing was sent.");
  return request.refusal.slice(0, -" Nothing was sent.".length);
}

test("a search reads with what the package bounds", () => {
  expect(readRequest('{"search": {"collection": "books", "q": "*"}}')).toEqual({
    collection: "books",
    q: "*",
    body: { q: "*", search_cutoff_ms: 15_000 },
    limit: undefined,
    offset: 0,
    facets: false,
    atOnce: undefined,
  });
  expect(read({ limit: 5, offset: 7, search_cutoff_ms: 20 })).toMatchObject({
    limit: 5,
    offset: 7,
    body: { q: "*", search_cutoff_ms: 20 },
  });
  expect(read({ facet_by: "genre" }).body).toEqual({
    q: "*",
    facet_by: "genre",
    search_cutoff_ms: 15_000,
    max_facet_values: 100,
  });
  expect(read({ facet_by: "genre", max_facet_values: 3 })).toMatchObject({
    facets: true,
    body: { max_facet_values: 3 },
  });
});

test("every digit of a number goes on as it was typed", () => {
  const request = readRequest('{"search": {"collection": "b", "q": 1.10, "num_typos": 9007199254740993}}');
  expect(JSON.stringify(request)).toContain('"num_typos":9007199254740993');
  expect(JSON.stringify(request)).toContain('"q":1.10');
  expect(request).toHaveProperty("collection", "b");
});

describe("a text that is no request", () => {
  test.each([
    "",
    "books",
    "[]",
    "{}",
    "null",
    '{"search": []}',
    '{"search": "books"}',
    '{"search": {"collection": "b", "q": "*"}} {}',
    '{"search": {"collection": "b", "q": "*"}, "more": 1}',
    '{"delete": {"collection": "b"}}',
    `{"search": ${"[".repeat(9)}${"]".repeat(9)}}`,
  ])("%j", (text) => {
    expect(refusal(text)).toBe(
      'The editor takes one JSON request such as {"search": {"collection": "books", "q": "*"}}.',
    );
  });

  test("names a member twice, or is too long", () => {
    expect(refusal('{"search": {"collection": "b", "q": "*", "\\u0071": "x"}}')).toBe(
      "The JSON request names one member twice.",
    );
    const long = (length: number) => textOf({}).padEnd(length, " ");
    expect(readRequest(long(262_144))).not.toHaveProperty("refusal");
    expect(refusal(long(262_145))).toBe("The text is longer than 256 KiB, the most the editor sends.");
  });
});

describe("a member that is not sent", () => {
  test("is named with what there is", () => {
    const { members } = TYPESENSE_OPERATIONS.search;
    expect(refusal(textOf({ colour: 1 }))).toBe(`search takes no member colour here. It takes ${members.join(", ")}.`);
    expect(refusal(textOf({ ["x".repeat(1_000)]: 1 }))).toStartWith(`search takes no member ${"x".repeat(64)} here.`);
    expect(refusal(textOf({ constructor: 1 }))).toStartWith("search takes no member constructor here.");
  });

  test.each([
    ["page", "Use limit and offset."],
    ["per_page", "Use limit and offset."],
    ["limit_hits", "Use limit."],
    ["preset", "A preset may switch on more than a search, so it is not sent."],
    ["enable_overrides", "Use enable_curations."],
    ["group_by", "Groups are not shown here. Count them with facet_by."],
    ["group_limit", "Groups are not shown here. Count them with facet_by."],
    ["conversation", "This would call a model of the server."],
    ["conversation_model_id", "This would call a model of the server."],
    ["voice_query", "This would call a model of the server."],
    ["nl_query", "This would call a model of the server."],
    ["personalization_user_id", "This would call a model of the server."],
  ])("%s, with what to do in its place", (name, sentence) => {
    expect(refusal(textOf({ [name]: true }))).toStartWith(sentence);
  });

  test("is one that would send a text elsewhere or count the search", () => {
    for (const name of ["enable_analytics", "remote_embedding_num_tries", "remote_embedding_timeout_ms", "x-a"]) {
      expect(refusal(textOf({ [name]: 1 }))).toStartWith(`search takes no member ${name} here.`);
    }
  });
});

describe("a value", () => {
  test.each([[["a"]], [{ a: 1 }], [null]])("%j is none of a parameter", (value) => {
    expect(refusal(textOf({ query_by: value }))).toBe(
      "query_by takes a text, a number, or true or false. Write a list as one text with commas.",
    );
  });

  test("the collection is a text of its length, and q is there", () => {
    for (const collection of ["", 5, "x".repeat(513)]) {
      expect(refusal(textOf({ collection }))).toBe(
        "search needs collection, the name as a text of 1 to 512 characters.",
      );
    }
    expect(read({ collection: "x".repeat(512) }).collection).toHaveLength(512);
    expect(refusal('{"search": {"collection": "b"}}')).toBe('search needs q. "*" matches every document.');
  });

  test.each<[string, readonly number[], readonly unknown[], string]>([
    [
      "limit",
      [0, 1, 10_000],
      [-1, 1.5, 10_001, "5", true],
      "limit is a whole number from 0 to 10,000. Leave it out to page through every hit.",
    ],
    ["offset", [0, 4_294_967_295], [-1, 4_294_967_296], "offset is a whole number from 0 to 4,294,967,295."],
    ["search_cutoff_ms", [1, 30_000], [0, 30_001], "search_cutoff_ms is a whole number from 1 to 30,000."],
  ])("%s is one of its range", (name, right, wrong, sentence) => {
    for (const value of right) expect(read({ [name]: value })).toBeDefined();
    for (const value of wrong) expect(refusal(textOf({ [name]: value }))).toBe(sentence);
  });

  test("a number of values is one of its range, with facet_by alone", () => {
    for (const max_facet_values of [0, 10_001]) {
      expect(refusal(textOf({ facet_by: "a", max_facet_values }))).toBe(
        "max_facet_values is a whole number from 1 to 10,000.",
      );
    }
  });
});

test("facets and hits are not asked for together", () => {
  for (const name of HIT_MEMBERS) {
    expect(refusal(textOf({ facet_by: "a", [name]: 1 }))).toBe(
      `facet_by answers the counts alone. Leave out ${name}, or leave out facet_by.`,
    );
  }
  expect(refusal(textOf({ facet_query: "a:b" }))).toBe("facet_query belongs to facet_by.");
  expect(refusal(textOf({ max_facet_values: 5 }))).toBe("max_facet_values belongs to facet_by.");
});

describe("a search whose next request would have another order is read at once", () => {
  test.each<[object, AtOnce | undefined]>([
    [{ sort_by: "_rand():asc" }, "random"],
    [{ sort_by: "n:asc,_rand (5):desc" }, "random"],
    [{ sort_by: "_text_match(buckets: 10):desc,n:desc" }, "buckets"],
    [{ sort_by: "_text_match(bucket_size: 3):desc" }, "buckets"],
    [{ sort_by: "bucket:desc" }, undefined],
    [{ sort_by: "_text_match:desc,n:desc" }, undefined],
    [{ vector_query: "v:([0.1])" }, "no-k"],
    [{ vector_query: "v:([0.1], k: 20)" }, undefined],
    [{ vector_query: "v:([], id: 5, k:20)" }, undefined],
    [{ vector_query: "k:([0.1])" }, "no-k"],
    [{ vector_query: "k:([0.1] ,\nk : 20)" }, undefined],
    [{ vector_query: "" }, undefined],
    [{ q: "river", query_by: "t", vector_query: "v:([0.1], k: 20)" }, "fused"],
    [{ q: "river", vector_query: "v:([0.1], k: 20)" }, undefined],
    [{ include_fields: "$other(*, strategy: merge)" }, "ids"],
    [{ include_fields: "$other(x) as id" }, "ids"],
    [{ include_fields: "$other(x) as idea, $other(y, strategy: nest)" }, undefined],
  ])("%j", (members, why) => {
    expect(read(members).atOnce).toBe(why);
  });
});
