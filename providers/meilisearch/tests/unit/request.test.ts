/** What the editor's text is read as, and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { EDITOR_OPERATIONS } from "../../src/operations";
import { readRequest } from "../../src/request";

const read = (request: unknown) => readRequest(typeof request === "string" ? request : JSON.stringify(request));
function refusal(request: unknown): string {
  const reading = read(request);
  if (!("refusal" in reading)) throw new Error("nothing was refused");
  expect(reading.refusal).toEndWith("Nothing was sent.");
  return reading.refusal.slice(0, -" Nothing was sent.".length);
}
const search = (more: object) => ({ search: { index: "movies", ...more } });
const documents = (more: object) => ({ documents: { index: "movies", ...more } });

describe("a text that is no request", () => {
  test.each([
    "",
    "x",
    "[]",
    "null",
    "{}",
    '{"search":1}',
    '{"drop":{}}',
    '{"toString":{}}',
    '{"search":{},"tasks":{}}',
  ])("%s", (text) => {
    expect(refusal(text)).toStartWith("The editor takes one JSON request such as");
  });

  test("of very many small values up to its 1 MiB is one", () => {
    const text = `{"add":{"index":"a","documents":[{"id":1,"n":[${'{"1":1},'.repeat(120_000)}0]}]}}`;
    expect(read(text)).toMatchObject({ operation: "add" });
  });

  test("holds a member twice, or is too deep or too long", () => {
    expect(refusal('{"search":{"index":"a","index":"b"}}')).toBe("The JSON request names one member twice.");
    expect(refusal(`{"search":{"index":"a","q":${"[".repeat(200)}${"]".repeat(200)}}}`)).toStartWith("The editor");
    expect(refusal(" ".repeat(1_048_577))).toBe("The text is longer than 1 MiB, the most the editor sends.");
  });
});

describe("the members", () => {
  test("of each operation are the ones on its list", () => {
    for (const [name, { members }] of Object.entries(EDITOR_OPERATIONS)) {
      expect(refusal({ [name]: { index: "a", retrieveVectors: true } })).toBe(
        `${name} takes no member ${name === "tasks" ? "index" : "retrieveVectors"} here. It takes ${members.join(", ")}.`,
      );
    }
    // The members Meilisearch 1.60 takes in these two bodies and the package does not.
    for (const name of [
      "inlineRule",
      "media",
      "personalize",
      "retrieveVectors",
      "showPerformanceDetails",
      "useNetwork",
    ]) {
      expect(refusal(search({ [name]: true }))).toStartWith(`search takes no member ${name} here.`);
    }
    for (const name of ["retrieveVectors", "useNetwork"]) {
      expect(refusal({ documents: { index: "a", [name]: true } })).toStartWith(
        `documents takes no member ${name} here.`,
      );
    }
    expect(refusal(search({ page: 1 }))).toBe("Use limit and offset.");
    expect(refusal(search({ hitsPerPage: 1 }))).toBe("Use limit and offset.");
    expect(refusal(search({ "a\u202eb": 1 }))).toContain("no member a\\u202eb here");
  });

  test("name an index", () => {
    expect(refusal({ search: { q: "x" } })).toBe("search needs index, the name as a text.");
    expect(refusal({ search: { index: "a/b" } })).toContain("is not the name of an index");
  });
});

describe("a read", () => {
  test("is handed on as it was typed, beside its index and its page", () => {
    const reading = read(
      '{"documents":{"index":"movies","filter":"a = 1.10","sort":["a:asc"],"fields":["a"],"limit":7,"offset":3}}',
    );
    expect(reading).toMatchObject({ operation: "documents", index: "movies", limit: 7, offset: 3, facets: false });
    expect("body" in reading && JSON.stringify(reading.body)).toBe(
      '{"filter":"a = 1.10","sort":["a:asc"],"fields":["a"]}',
    );
    expect(read(search({ q: "x" }))).toMatchObject({ limit: undefined, offset: 0, notice: undefined });
    const scored = read('{"search":{"index":"a","rankingScoreThreshold":0.50}}');
    expect("body" in scored && JSON.stringify(scored.body)).toBe('{"rankingScoreThreshold":0.50}');
  });

  test("bounds its page", () => {
    for (const limit of [-1, 1.5, "7", 10_001, null]) {
      expect(refusal(search({ limit }))).toStartWith("limit is a whole number from 0 to 10,000.");
    }
    expect(read(search({ limit: 0 }))).toMatchObject({ limit: 0 });
    expect(refusal(documents({ limit: 0 }))).toStartWith("limit is a whole number from 1 to 10,000.");
    for (const offset of [-1, 0.5, "1", 1e300])
      expect(refusal(search({ offset }))).toBe("offset is a whole number from 0.");
  });

  test("by ids takes ids alone", () => {
    expect(read(documents({ ids: [1, "b"], fields: ["a"] }))).toMatchObject({ ids: [{ rawJSON: "1" }, "b"] });
    for (const ids of [[], [1.5], ["a b"], "a", Array.from({ length: 1_001 }, (_, at) => at)]) {
      expect(refusal(documents({ ids }))).toStartWith("ids is a list of 1 to 1,000 ids");
    }
    for (const beside of ["limit", "offset", "sort"]) {
      expect(refusal(documents({ ids: [1], [beside]: 1 }))).toContain(`Leave out ${beside}, or leave out ids.`);
    }
  });

  test("with a number a filter cannot tell from the next says so", () => {
    expect(read(search({ filter: "a = 9007199254740993" }))).toMatchObject({
      notice: "A filter compares numbers as doubles, so numbers near 9007199254740993 match as well.",
    });
  });

  test("for facets takes nothing that shapes hits", () => {
    expect(read(search({ facets: ["genre"] }))).toMatchObject({ facets: true });
    for (const facets of [[], null, "genre", [1]]) {
      expect(refusal(search({ facets }))).toBe("facets is a list of names of fields.");
    }
    expect(refusal(search({ facets: ["a"], limit: 5 }))).toBe(
      "facets answers the counts alone. Leave out limit, or leave out facets.",
    );
  });

  test("with hybrid needs a vector, so no text goes to an embedder", () => {
    const hybrid = { embedder: "default" };
    const sentence = "hybrid needs a vector here: without one the server would send the text to its embedder.";
    for (const vector of [undefined, null, [], "x"]) expect(refusal(search({ hybrid, vector }))).toBe(sentence);
    expect(read(search({ hybrid, vector: [0.5] }))).toMatchObject({ operation: "search" });
    expect(read(search({ hybrid: null }))).toMatchObject({ operation: "search" });
  });
});

describe("tasks", () => {
  test("are filtered by closed lists", () => {
    expect(read({ tasks: {} })).toEqual({ operation: "tasks", writes: false, limit: 20, params: {} });
    expect(
      read({ tasks: { uids: [1, 2], statuses: ["failed"], types: ["documentDeletion"], indexUids: ["a"], limit: 5 } }),
    ).toMatchObject({
      limit: 5,
      params: { uids: "1,2", statuses: "failed", types: "documentDeletion", indexUids: "a" },
    });
    for (const [name, list] of [
      ["uids", [1.5]],
      ["uids", []],
      ["statuses", ["done"]],
      ["types", ["a,b"]],
      ["indexUids", ["*"]],
      ["indexUids", "a"],
    ] as const) {
      expect(refusal({ tasks: { [name]: list } })).toStartWith(`${name} is a list of 1 to 1,000 of these: `);
    }
    expect(refusal({ tasks: { limit: 0 } })).toBe("limit is a whole number from 1 to 1,000.");
  });
});

describe("a write", () => {
  test("of documents holds objects whose values the server keeps", () => {
    const reading = read('{"add":{"index":"a","documents":[{"id":1,"n":1.10}]}}');
    expect("documents" in reading && JSON.stringify(reading.documents)).toBe('[{"id":1,"n":1.10}]');
    for (const list of [[], [1], {}, undefined]) {
      expect(refusal({ update: { index: "a", documents: list } })).toStartWith("documents is a list of 1 to 10,000");
    }
    expect(refusal('{"add":{"index":"a","documents":[{"id":18446744073709551616}]}}')).toContain("as a text");
  });

  test("that deletes names ids or a condition, never both and never neither", () => {
    expect(read({ delete: { index: "a", ids: [1] } })).toMatchObject({ operation: "delete", writes: true });
    expect(read({ delete: { index: "a", filter: "x = 1" } })).toMatchObject({ filter: "x = 1" });
    expect(refusal({ delete: { index: "a" } })).toBe("delete takes either ids or filter.");
    expect(refusal({ delete: { index: "a", ids: [1], filter: "x = 1" } })).toBe("delete takes either ids or filter.");
    expect(refusal({ delete: { index: "a", ids: [] } })).toStartWith("ids is a list of 1 to 1,000 ids");
    expect(refusal({ delete: { index: "a", filter: "" } })).toContain("names a condition");
  });
});
