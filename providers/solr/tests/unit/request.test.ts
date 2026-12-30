/** The editor's text as one request: what is refused before anything is sent, and what is sent of the rest. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";

const read = (value: unknown) => readRequest(typeof value === "string" ? value : JSON.stringify(value));
const query = (members: object) => read({ query: { collection: "products", ...members } });

function refusal(reading: ReturnType<typeof readRequest>): string {
  if (!("refusal" in reading)) throw new Error("nothing was refused");
  expect(reading.refusal).toEndWith("Nothing was sent.");
  return reading.refusal;
}
function sent(reading: ReturnType<typeof readRequest>) {
  if ("refusal" in reading) throw new Error(reading.refusal);
  return reading;
}
const wire = (reading: ReturnType<typeof readRequest>) => JSON.stringify(sent(reading).body);

describe("the form", () => {
  test.each([
    "",
    " ",
    "SELECT 1",
    "[]",
    "null",
    "{}",
    '{"query":',
    '{"query":{"collection":"a"}} trailing',
    '{"query":{"collection":"a"},"commit":{"collection":"a"}}',
    '{"update":{"collection":"a"}}',
    '{"query":[]}',
    '{"query":"*:*"}',
    `{"query":${"[".repeat(100)}`,
  ])("%s is no request", (text) => {
    expect(refusal(read(text))).toStartWith("The editor takes one JSON request such as");
  });

  test("a member named twice is refused, at any depth", () => {
    expect(refusal(read('{"query":{"collection":"a","limit":1,"limit":2}}'))).toContain("names one member twice");
    expect(refusal(read('{"add":{"collection":"a","docs":[{"id":"1","id":"2"}]}}'))).toContain("twice");
  });

  test("of very many small values up to its 1 MiB is one", () => {
    const text = `{"add":{"collection":"a","docs":[{"id":"1","n":{"add":[${'{"1":1},'.repeat(120_000)}0]}}]}}`;
    expect(sent(read(text))).toMatchObject({ operation: "add", documents: 1 });
  });

  test("a text over 1 MiB is refused, and a collection's name is one the server could have", () => {
    expect(refusal(query({ query: "x".repeat(1_048_576) }))).toContain("longer than 1 MiB");
    for (const collection of ["a/b", "a,b", "", "..", "-a", 5]) {
      expect(refusal(read({ query: { collection } }))).toContain("collection");
    }
    expect(refusal(read({ commit: {} }))).toContain("needs collection");
  });

  test("a member the operation does not have is refused by its name", () => {
    expect(refusal(query({ limits: 1 }))).toStartWith("query takes no member limits here. It takes collection, query,");
    expect(refusal(query({ queries: { rows: "1" } }))).toContain("Write the clause inside query or filter");
    expect(refusal(read({ commit: { collection: "a", docs: [] } }))).toContain("commit takes no member docs");
    expect(refusal(query({ "a\u202eb": 1 }))).toContain("a\\u202eb");
  });
});

/** Names outside the closed list. */
const REACH = [
  "queries",
  "stream.body",
  "stream.url",
  "stream.file",
  "shards",
  "shards.qt",
  "qt",
  "wt",
  "tr",
  "collection",
  "timeAllowed",
  "cursorMark",
  "expandMacros",
  "json.limit",
  "sub.q",
  "echoParams",
  "canCancel",
  "commit",
];

describe("a parameter", () => {
  test.each([...REACH, ...REACH.map((name) => name.toUpperCase()), "__proto__", "constructor", "", "q", "fl", "rows"])(
    "%s is refused as a parameter",
    (name) => {
      const params = JSON.parse(`{${JSON.stringify(name)}:"x"}`) as object;
      expect(refusal(query({ params }))).toContain("params takes no");
    },
  );

  test.each(REACH.filter((name) => name !== "collection"))("%s is refused as a member", (name) => {
    expect(refusal(query({ [name]: "x" }))).toContain("query takes no member");
  });

  test.each([
    "defType",
    "qf",
    "mm.autoRelax",
    "_route_",
    "shards.tolerant",
    "hl",
    "hl.fl",
    "hl.simple.pre",
    "f.name.hl.snippets",
    "f.name.hl",
  ])("%s is taken", (name) => {
    expect(wire(query({ limit: 1, params: { [name]: "x" } }))).toContain(JSON.stringify(name));
  });

  test.each([
    "hl.qt",
    "hl.other",
    "f.x.hl.qt",
    "f.x.hl.other",
    "hl.tag.other",
    "hl.q.op",
    "hlx",
    "hl.",
    "f..hl",
    "f.a.b.hl",
    "f.x.qt",
  ])("%s is no parameter of highlighting and is refused", (name) => {
    expect(refusal(query({ params: { [name]: "x" } }))).toBe(
      `params takes no ${name} here. It takes the parameters of the query parsers and of highlighting, and shards.tolerant. Nothing was sent.`,
    );
  });

  test("is a text, a number, a boolean or a list of those", () => {
    expect(wire(query({ limit: 1, params: { qf: ["a", "b^2"], ps: 1.5, hl: true } }))).toContain('"qf":["a","b^2"]');
    for (const value of [null, {}, [[]], [null], [{}]]) {
      expect(refusal(query({ params: { qf: value } }))).toContain("params holds");
    }
    expect(refusal(query({ params: [] }))).toContain("params is an object");
  });
});

describe("a join that names an address", () => {
  const backslash = "\\";
  const join = "{!join fromIndex=a from=id to=id solrUrl='x'}*:*";
  const nested = (text: string) => `_query_:"${text.replaceAll(/["\\]/g, (each) => backslash + each)}"`;

  test.each<[string, object]>([
    ["in query", { query: join }],
    ["in a filter", { filter: ["a:1", join] }],
    ["inside a text", { query: nested(join) }],
    ["inside a text inside a text", { query: nested(nested(join)) }],
    ["with an escaped letter", { query: `_query_:"{!join s${backslash}olrUrl=x}"` }],
    ["with a letter by its number", { query: `_query_:"{!join ${backslash}u0073olrUrl=x}"` }],
    ["with a letter by its number, twice over", { query: nested(`_query_:"{!join ${backslash}u0073olrUrl=x}"`) }],
    ["with space before the sign", { query: "{!join solrUrl \t\u001c= x}*:*" }],
    ["as a member of the query's own language", { query: { join: { solrUrl: "x", query: "*:*" } } }],
    ["in a parameter", { params: { bq: join } }],
    ["in a facet", { facet: { a: { type: "query", q: join } } }],
    ["in fields", { fields: "x:query({!join solrUrl=x v=y})" }],
  ])("is refused %s", (_where, members) => {
    expect(refusal(query(members))).toBe(
      "A search takes no solrUrl here: it makes the server send a request to an address of its own. Nothing was sent.",
    );
  });

  test("and its neighbours are not", () => {
    for (const text of [
      "solrUrl",
      "solrUrl:x",
      "title:solrUrl",
      "{!join from=id to=id fromIndex=other}*:*",
      "a\\:b",
      "/\\d+/",
    ]) {
      expect(sent(query({ query: text })).writes).toBeFalse();
    }
  });

  test("a text escaped over and over is refused in a moment", () => {
    const started = performance.now();
    const text = `${backslash}u005c${"u005c".repeat(150_000)}`;
    expect(refusal(query({ query: text }))).toContain("escaped");
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("a query", () => {
  test("is written under the API's own names, without the collection", () => {
    const reading = sent(query({ query: "a:1", filter: ["b:2"], fields: ["id"], sort: "id asc", limit: 5, offset: 2 }));
    expect(reading).toMatchObject({ operation: "query", collection: "products", writes: false, limit: 5 });
    expect(JSON.stringify(reading.body)).toBe(
      '{"query":"a:1","filter":["b:2"],"fields":["id"],"sort":"id asc","limit":5,"offset":2}',
    );
  });

  test("asks for every document where it names none, and takes the query's own language", () => {
    expect(wire(query({}))).toBe('{"query":"*:*"}');
    expect(wire(query({ query: { bool: { must: "a:1" } } }))).toBe('{"query":{"bool":{"must":"a:1"}}}');
    for (const value of [1, null, [], true]) expect(refusal(query({ query: value }))).toContain("query is a text");
  });

  test("limit is a whole number to 10,000", () => {
    for (const limit of [0, 1, 10_000]) expect(sent(query({ limit }))).toMatchObject({ limit });
    expect(refusal(query({ limit: 10_001 }))).toBe(
      "limit is at most 10,000: leave it out to page through every match. Nothing was sent.",
    );
    for (const limit of [-1, 1.5, "5", null]) expect(refusal(query({ limit }))).toContain("limit is a whole number");
    // A number is sent in the one form every server reads as whole.
    expect(wire(read('{"query":{"collection":"a","limit":1e1}}'))).toBe('{"query":"*:*","limit":10}');
  });

  test("offset needs limit", () => {
    expect(refusal(query({ offset: 1 }))).toContain("offset needs limit");
    for (const offset of [-1, 0.5, "1"]) expect(refusal(query({ limit: 1, offset }))).toContain("offset is a whole");
  });

  test("sort is a text the key can be added to", () => {
    for (const sort of ["", " ", "id asc,", "id asc, ", 5, ["id asc"]]) {
      expect(refusal(query({ sort }))).toContain("sort is a text");
    }
  });

  test("facet answers the facets alone", () => {
    expect(wire(query({ facet: { a: "max(price)" } }))).toBe('{"query":"*:*","facet":{"a":"max(price)"},"limit":0}');
    expect(sent(query({ facet: {}, limit: 0 }))).toMatchObject({ facets: true });
    expect(refusal(query({ facet: {}, limit: 1 }))).toContain("answers the facets alone");
    expect(refusal(query({ facet: {}, limit: 0, offset: 1 }))).toContain("answers the facets alone");
    expect(refusal(query({ facet: [] }))).toContain("facet is an object");
  });
});

describe("a write", () => {
  test("add sends the documents, each number and name as it was typed", () => {
    const docs = '[{"id":"1","n":9007199254740993,"p":1.10,"__proto__":{"constructor":-0}}]';
    const reading = read(`{"add":{"collection":"a","docs":${docs},"commit":true}}`);
    expect(wire(reading)).toBe(docs);
    expect(sent(reading)).toMatchObject({ operation: "add", writes: true, documents: 1, options: { commit: "true" } });
  });

  test("a list holds 1 to 1,000", () => {
    const docs = (count: number) => Array.from({ length: count }, (_, at) => ({ id: at }));
    expect(sent(read({ add: { collection: "a", docs: docs(1_000) } }))).toMatchObject({
      documents: 1_000,
      options: {},
    });
    for (const value of [[], docs(1_001), {}, [1], [[]], [null], undefined]) {
      expect(refusal(read({ add: { collection: "a", docs: value } }))).toContain("docs is a list of 1 to 1,000");
    }
    const ids = docs(1_001).map(({ id }) => String(id));
    expect(refusal(read({ delete: { collection: "a", ids } }))).toContain("ids is a list of 1 to 1,000");
  });

  test("delete takes ids or a query", () => {
    expect(wire(read('{"delete":{"collection":"a","ids":["1",9007199254740993]}}'))).toBe(
      '{"delete":["1",9007199254740993]}',
    );
    const byQuery = read({ delete: { collection: "a", query: "price:0" } });
    expect(wire(byQuery)).toBe('{"delete":{"query":"price:0"}}');
    expect(sent(byQuery)).toMatchObject({ query: "price:0" });
    for (const ids of [[], [1.5], [null], [{}], "1", [true]]) {
      expect(refusal(read({ delete: { collection: "a", ids } }))).toContain("ids is a list");
    }
    expect(refusal(read('{"delete":{"collection":"a","ids":[1.0]}}'))).toContain("ids is a list");
    for (const value of ["", " \n", 5, {}]) {
      expect(refusal(read({ delete: { collection: "a", query: value } }))).toContain("query is a text");
    }
    for (const both of [{}, { ids: ["1"], query: "a:1" }]) {
      expect(refusal(read({ delete: { collection: "a", ...both } }))).toContain("either ids or query");
    }
  });

  test("the commit is one of three", () => {
    const add = (members: object) => read({ add: { collection: "a", docs: [{ id: "1" }], ...members } });
    expect(sent(add({ commit: false }))).toMatchObject({ options: {} });
    expect(sent(add({ commitWithin: 3_600_000 }))).toMatchObject({ options: { commitWithin: "3600000" } });
    for (const commitWithin of [0, 1.5, "5", 3_600_001])
      expect(refusal(add({ commitWithin }))).toContain("commitWithin");
    expect(refusal(add({ commit: "true" }))).toContain("commit is true or false");
    expect(refusal(add({ commit: false, commitWithin: 5 }))).toContain("not both");
    expect(wire(read({ commit: { collection: "a" } }))).toBe('{"commit":{}}');
  });
});
