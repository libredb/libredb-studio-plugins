/** The rows of a SELECT and the answer of an ASK, wherever the connection cut them, and answers that break off. */
import { describe, expect, test } from "bun:test";
import type { SparqlError } from "../../src/errors";
import { answerOfAsk, bindingsParser, rowsOfText } from "../../src/json-rows";
import { wordsBehindJson } from "../../src/broken-end";
import { partsOf, readAll, selected, text, typed, uri } from "../helpers/answers";

const read = (body: string, size = 64, page?: { offset: number; limit: number }) =>
  readAll(bindingsParser(), partsOf(body, size), page);

const ROWS = [
  { s: uri("http://example.org/1"), n: typed("1", "integer"), t: text("caf\u00e9 \u{1F600}") },
  { s: uri("http://example.org/2"), t: text("") },
  { s: { type: "bnode", value: "b" }, n: typed("2", "integer"), t: text('a":{"b":1,}],{[\\') },
];
const TABLE = [
  ["http://example.org/1", 1, "caf\u00e9 \u{1F600}"],
  ["http://example.org/2", null, ""],
  ["_:b", 2, 'a":{"b":1,}],{[\\'],
];

describe("a SELECT", () => {
  test("cut at every byte gives the same rows", async () => {
    const body = selected(["s", "n", "t"], ROWS);
    for (const size of [1, 2, 3, 7, body.length]) {
      const { rows, error } = await read(body, size);
      expect({ rows, error }).toEqual({ rows: TABLE, error: undefined });
    }
    const bytes = Buffer.from(body);
    for (let at = 1; at < bytes.length; at += 1) {
      const { rows } = await readAll(bindingsParser(), [bytes.subarray(0, at), bytes.subarray(at)]);
      expect(rows).toEqual(TABLE);
    }
  });

  test("has a column for each variable, a name once, with the type of its first values", async () => {
    const { columns, rows } = await read(selected(["s", "n", "s", "t"], ROWS), 10_000);
    expect(columns).toEqual([
      { name: "s", type: "mixed" },
      { name: "n", type: "integer" },
      { name: "t", type: "string" },
    ]);
    expect(rows).toEqual(TABLE);
  });

  test("gives the rows behind the offset, as many as the limit, and the types of the first of all", async () => {
    const many = Array.from({ length: 300 }, (_, at) => ({
      n: at < 250 ? typed(`${at}`, "integer") : uri(`urn:${at}`),
    }));
    const { columns, rows } = await read(selected(["n"], many), 1_000, { offset: 249, limit: 2 });
    expect(rows).toEqual([[249], ["urn:250"]]);
    expect(columns).toEqual([{ name: "n", type: "integer" }]);
  });

  test("without a row has its columns", async () => {
    const { columns, rows, error } = await read(selected(["a"], []));
    expect({ columns, rows, error }).toEqual({ columns: [{ name: "a", type: "string" }], rows: [], error: undefined });
  });

  test.each([
    ["without a variable", selected([], [{}]), "query", "The query names no variable, so its rows hold nothing."],
    [
      "of 1,001 columns",
      selected(
        Array.from({ length: 1_001 }, (_, at) => `v${at}`),
        [],
      ),
      "byte-budget-refusal",
      "1,000",
    ],
    ["without its variables", '{"head":{},"results":{"bindings":[]}}', "connection", "does not answer in the SPARQL"],
    ["with a name that is none", '{"head":{"vars":[1]},"results":{"bindings":[]}}', "connection", "does not answer"],
    ["without a list", '{"head":{"vars":["a"]}}', "connection", "does not answer in the SPARQL protocol"],
    ["that is another JSON", "[1, 2]", "connection", "does not answer in the SPARQL protocol"],
    ["that is a page", "<!DOCTYPE html><html></html>", "connection", "does not answer in the SPARQL protocol"],
    ["that is empty", "", "connection", "does not answer in the SPARQL protocol"],
    ["with a row that is none", '{"head":{"vars":["a"]},"results":{"bindings":[1]}}', "connection", "does not answer"],
  ])("%s is an error", async (_, body, kind, said) => {
    const { error } = await read(body);
    expect((error as SparqlError).kind).toBe(kind as "query");
    expect((error as SparqlError).message).toContain(said);
  });

  test.each([
    [
      "a variable",
      '{"head":{"vars":["a"]},"results":{"bindings":[{"a":{"type":"uri","value":"1"},"a":{"type":"uri","value":"2"}}]}}',
    ],
    [
      "a value",
      '{"head":{"vars":["a"]},"results":{"bindings":[{"a":{"type":"literal","value":"1","v\\u0061lue":"2"}}]}}',
    ],
    ["the variables", '{"head":{"vars":["a"],"vars":["b"]},"results":{"bindings":[]}}'],
    ["the rows", '{"head":{"vars":["a"]},"results":{"bindings":[{}]},"results":{"bindings":[{},{}]}}'],
  ])("that has %s twice is refused and never one of the two alone", async (_, body) => {
    const { error } = await read(body);
    expect((error as SparqlError).message).toBe(
      "An object of the server's answer has one name twice, so one of its two values would be lost.",
    );
  });

  test("with a row over 16 MiB is refused, and what stands beside the rows over 1 MiB", async () => {
    const head = '{"head":{"vars":["a"]},"results":{"bindings":[{"a":{"type":"literal","value":"';
    const part = Buffer.alloc(1_048_576, 120);
    const large = await readAll(bindingsParser(), [Buffer.from(head), ...Array.from({ length: 17 }, () => part)]);
    expect((large.error as Error).message).toBe("One row is larger than 16 MiB, the most this provider reads.");
    const beside = await readAll(bindingsParser(), [Buffer.from('{"x":"'), ...Array.from({ length: 5 }, () => part)]);
    expect((beside.error as Error).message).toContain("beside the rows of this answer is larger than 1 MiB");
  });

  test("of many columns and empty rows is converted in small batches", async () => {
    const vars = Array.from({ length: 1_000 }, (_, at) => `v${at}`);
    const parser = bindingsParser();
    parser.take(Buffer.from(selected(vars, [])));
    expect(parser.columns([]).length).toBe(1_000);
    const { rows } = await read(
      selected(
        vars,
        Array.from({ length: 2_000 }, () => ({})),
      ),
      1_048_576,
    );
    expect(rows.length).toBe(2_000);
  });
});

const HEAD = '{"head":{"vars":["a"]},"results":{"bindings":[';
const ROW = '{"a":{"type":"literal","value":"x, \\"y\\" ## z"}}';
const CANCELLED =
  "\n##  Query cancelled due to timeout during execution   ##\n##  ****          Incomplete results  ****   ##\n";

describe("an answer that breaks off", () => {
  test.each([
    ["with the server's words behind a row", `${HEAD}${ROW},${ROW}${CANCELLED}`, 1, "Query cancelled due to timeout"],
    ["with words that hold a comma", `${HEAD}${ROW},${ROW},Sorry, 1 "thing", failed`, 2, ': Sorry, 1 "thing", failed'],
    ["with words in place of the first row", `${HEAD}The port 1 is not allowed`, 0, ": The port 1 is not allowed"],
    ["with words that begin with a digit", `${HEAD}${ROW},500 failed`, 1, ": 500 failed"],
    ["with words behind its end", `${HEAD}${ROW}]}}Out of memory`, 1, ": Out of memory"],
    ["inside of a string", `${HEAD}${ROW},${ROW.slice(0, 30)}`, 1, "before its end. Narrow the query"],
    ["behind a comma", `${HEAD}${ROW},`, 0, "before its end. Narrow the query"],
    ["before its end", `${HEAD}${ROW}]}`, 1, "before its end. Narrow the query"],
  ])("%s", async (_, body, whole, said) => {
    for (const size of [1, 10, 1_000]) {
      const { rows, error } = await read(body, size);
      expect((error as SparqlError).kind).toBe("database");
      expect((error as SparqlError).message).toContain(said);
      expect(rows.length).toBeGreaterThanOrEqual(size === 1_000 && whole > 1 ? whole : Math.min(whole, 1));
    }
  });

  test("is a whole page where the page ends before it", async () => {
    const { rows, error } = await read(`${HEAD}${ROW},${ROW},Sorry, no`, 1_000, { offset: 0, limit: 2 });
    expect({ rows: rows.length, error }).toEqual({ rows: 2, error: undefined });
  });

  test("of a long row is told by the words behind it alone", () => {
    const tail = `${"long ".repeat(50)}\\"{}"}}, {"a":{"type":"uri","value":"http://example.org"}}\n## Stopped: "x"`;
    expect(wordsBehindJson(tail)).toBe('## Stopped: "x"');
    expect(wordsBehindJson('{"a":"b')).toBeUndefined();
    expect(wordsBehindJson("")).toBeUndefined();
  });
});

test("the rows of an answer read whole are the texts of their values", () => {
  expect(rowsOfText(selected(["s", "n"], ROWS))[0]).toEqual({
    s: "http://example.org/1",
    n: "1",
    t: "caf\u00e9 \u{1F600}",
  });
  for (const body of ["", "[]", '{"results":{}}', '{"results":{"bindings":[1]}}', '{"boolean":true}']) {
    expect(() => rowsOfText(body)).toThrow("The address does not answer in the SPARQL protocol.");
  }
  const many = `{"results":{"bindings":[${"{},".repeat(100_000)}{}]}}`;
  expect(() => rowsOfText(many)).toThrow("has more than 100,000 parts, the most this provider reads.");
});

describe("an ASK", () => {
  test("is its boolean", () => {
    expect(answerOfAsk('{"head":{},"boolean":true}')).toBe(true);
    expect(answerOfAsk('{"boolean":false}')).toBe(false);
  });

  test.each(["", "{", "true", "null", '{"boolean":"true"}', "<html>", selected(["a"], [])])("%s is none", (body) => {
    expect(() => answerOfAsk(body)).toThrow("The address does not answer in the SPARQL protocol.");
  });
});
