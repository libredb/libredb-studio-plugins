/** The editor's text as one request: what each operation takes, what is sent of it, and what is refused before that. */
import { describe, expect, test } from "bun:test";
import { OPERATIONS } from "../../src/operations";
import { type EditorRequest, readRequest } from "../../src/request";
import { CHANGES, MAKES, READS } from "../helpers/statements";

const NOT_A_REQUEST = 'The editor takes one JSON request such as {"get": {"collection": "docs"}}. Nothing was sent.';

function read(text: string): EditorRequest {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  return request;
}
function refusal(text: string): string {
  const request = readRequest(text);
  if ("refusal" in request) return request.refusal;
  throw new Error(`nothing was refused: ${text}`);
}
/** A request of `operation` on `docs`, with `rest` as it is typed. */
const of = (operation: string, rest = "") => `{"${operation}": {"collection": "docs"${rest}}}`;
const sent = (text: string) => JSON.stringify(read(text).body);

describe("an operation", () => {
  test("each of the table is read, and is known as a read or a write", () => {
    for (const text of [...Object.values(READS), ...MAKES, ...CHANGES.map(([, each]) => each)]) {
      const { operation, collection, database, writes } = read(text);
      expect({ collection, database, writes }).toEqual({
        collection: "docs",
        database: undefined,
        writes: OPERATIONS[operation].writes,
      });
    }
  });

  test.each([
    ["no JSON", "SELECT 1"],
    ["empty", ""],
    ["a list", "[]"],
    ["null", "null"],
    ["no operation", "{}"],
    ["two operations", '{"get": {"collection": "a"}, "count": {"collection": "a"}}'],
    ["a value that is no object", '{"get": "docs"}'],
    ["null in its place", '{"count": null}'],
    ["two requests", '{"get": {"collection": "a"}} {"count": {"collection": "a"}}'],
  ])("%s is no request", (_what, text) => {
    expect(refusal(text)).toBe(NOT_A_REQUEST);
  });

  test("a name outside the table is refused with the table", () => {
    for (const name of ["reset", "fork", "search", "GET", "constructor", "__proto__"]) {
      expect(refusal(of(name))).toBe(
        `${name} is not an operation of this editor. It takes get, query, count, add, update, upsert, delete, as in {"get": {"collection": "docs"}}. Nothing was sent.`,
      );
    }
    expect(refusal(of("x\\u202ey"))).not.toMatch(/\u202e/);
  });
});

describe("a member", () => {
  test("outside the operation's table is refused with the table, also one the server would pass over", () => {
    expect(refusal(of("count", ', "where": {"k": 1}'))).toBe(
      "count takes no member where. It takes collection, database. Nothing was sent.",
    );
    for (const name of ["read_level", "ID", "embedding", "tenant", "constructor"]) {
      expect(refusal(of("get", `, "${name}": 1`))).toStartWith(`get takes no member ${name}. It takes collection, `);
    }
    expect(refusal(of("add", ', "ids": ["a"], "embeddings": [[1]], "where": {}'))).toStartWith("add takes no member");
  });

  test("the two a user of Chroma's clients would write are refused with the way on", () => {
    expect(refusal(of("query", ', "query_texts": ["x"]'))).toBe(
      "query_texts needs an embedding function, which runs in Chroma's client libraries and not in the server. Send the embedding itself in query_embeddings. Nothing was sent.",
    );
    expect(refusal(of("delete", ', "ids": ["a"], "limit": 1'))).toBe(
      "delete takes no limit, since not every release of Chroma reads it. Name the records in ids. Nothing was sent.",
    );
  });

  test("written twice is refused, also where one is an escape", () => {
    const twice = "The JSON request names one member twice. Nothing was sent.";
    expect(refusal(of("delete", ', "ids": ["a"], "ids": ["b"]'))).toBe(twice);
    expect(refusal(of("delete", ', "ids": ["a"], "\\u0069ds": ["b"]'))).toBe(twice);
    expect(refusal('{"get": {"collection": "a"}, "\\u0067et": {"collection": "b"}}')).toBe(twice);
    expect(refusal(of("get", ', "where": {"k": 1, "k": 2}'))).toBe(twice);
  });

  test("collection is required, and it and database are names a path can hold", () => {
    expect(refusal('{"get": {}}')).toBe("get needs collection, the collection's name as a text. Nothing was sent.");
    expect(refusal('{"get": {"collection": 1}}')).toStartWith("get needs collection");
    expect(refusal(of("get", ', "database": null'))).toBe("database is a text. Nothing was sent.");
    expect(refusal('{"get": {"collection": ".."}}')).toStartWith("collection must be a name of 1 to 1,000 characters");
    expect(refusal(of("get", ', "database": ""'))).toStartWith("database must be a name of 1 to 1,000 characters");
    expect(read(of("get", ', "database": "a/b"')).database).toBe("a/b");
  });
});

describe("a get", () => {
  test("sends what is written, its parts named, and its limit and offset for the paging alone", () => {
    const text = of("get", ', "ids": ["a"], "where": {"n": {"$gt": 1.10}}, "limit": 5, "offset": 2');
    expect(read(text)).toMatchObject({ limit: 5, offset: 2, include: new Set(["documents", "metadatas"]) });
    expect(sent(text)).toBe('{"ids":["a"],"where":{"n":{"$gt":1.10}},"include":["documents","metadatas"]}');
    expect(sent(of("get", ', "include": []'))).toBe('{"include":[]}');
  });

  test("a filter goes to the server as it is written, an empty $and too", () => {
    const filters = ', "where": {"$and": [], "__proto__": 9007199254740993}, "where_document": {"$contains": ""}';
    expect(sent(of("get", filters))).toBe(
      '{"where":{"$and":[],"__proto__":9007199254740993},"where_document":{"$contains":""},"include":["documents","metadatas"]}',
    );
    for (const name of ["where", "where_document"]) {
      for (const value of ['"k"', "[]", "null"]) {
        expect(refusal(of("get", `, "${name}": ${value}`))).toBe(`${name} is a JSON object. Nothing was sent.`);
      }
    }
  });

  test.each(["0", "1.5", '"5"', "4294967296", "-1", "null", "1e400"])("limit %s is refused", (limit) => {
    expect(refusal(of("get", `, "limit": ${limit}`))).toBe(
      "limit is a whole number from 1 to 4,294,967,295. Nothing was sent.",
    );
  });

  test("limit and offset at their ends", () => {
    expect(read(of("get", ', "limit": 4294967295, "offset": 0'))).toMatchObject({ limit: 4_294_967_295, offset: 0 });
    expect(refusal(of("get", ', "offset": 4294967296'))).toBe(
      "offset is a whole number from 0 to 4,294,967,295. Nothing was sent.",
    );
  });

  test("include is a list of different names the operation knows", () => {
    for (const include of ['["documents", "documents"]', '["distances"]', '["ids"]', '"documents"', "[1]", "null"]) {
      expect(refusal(of("get", `, "include": ${include}`))).toBe(
        "include is a list of different names out of documents, metadatas, embeddings, uris. Nothing was sent.",
      );
    }
    expect(refusal(of("query", ', "query_embeddings": [[1]], "include": ["x"]'))).toContain("uris, distances.");
  });

  test("ids are 1 to 1,000 texts, which may be asked for twice", () => {
    const ids = (count: number) => `, "ids": ${JSON.stringify(Array.from({ length: count }, (_, at) => `r${at}`))}`;
    expect(read(of("get", ids(1_000))).ids).toEqual([]);
    for (const wrong of [ids(0), ids(1_001), ', "ids": [""]', ', "ids": [1]', ', "ids": "a"', ', "ids": null']) {
      expect(refusal(of("get", wrong))).toBe(
        "ids is a list of 1 to 1,000 texts of at least one character. Nothing was sent.",
      );
    }
    expect(read(of("get", ', "ids": ["a", "a"]')).operation).toBe("get");
  });
});

describe("a query", () => {
  const query = (embeddings: number, more = "") =>
    of("query", `, "query_embeddings": ${JSON.stringify(Array.from({ length: embeddings }, () => [1]))}${more}`);

  test("sends its embeddings with the digits typed, and the server's own defaults written out", () => {
    const text = of("query", ', "query_embeddings": [[0.10, 16777217]]');
    expect(sent(text)).toBe(
      '{"query_embeddings":[[0.10,16777217]],"include":["documents","metadatas","distances"],"n_results":10}',
    );
    expect(read(text)).toMatchObject({ embeddings: 1, results: 10 });
    expect(read(query(2, ', "n_results": 5.0'))).toMatchObject({ embeddings: 2, results: 5, body: { n_results: 5 } });
  });

  test("answers at most 10,000 rows", () => {
    expect(read(query(100, ', "n_results": 100')).results).toBe(100);
    expect(refusal(query(1, ', "n_results": 10001'))).toBe(
      "n_results is a whole number from 1 to 10,000. Nothing was sent.",
    );
    expect(refusal(query(73, ', "n_results": 137'))).toBe(
      "A query answers at most 10,000 rows: lower n_results or send fewer embeddings. Nothing was sent.",
    );
  });

  test("needs 1 to 100 lists of numbers", () => {
    expect(refusal(of("query", ', "query_embeddings": [[1e39]]'))).toBe(
      "query_embeddings holds a number past 32 bit floats, in which the server keeps them. Nothing was sent.",
    );
    const needs = "query needs query_embeddings, a list of 1 to 100 lists of numbers. Nothing was sent.";
    for (const text of [of("query"), query(0), query(101), of("query", ', "query_embeddings": null')]) {
      expect(refusal(text)).toBe(needs);
    }
    for (const wrong of ["[1]", "[[]]", '[["1"]]', "[[null]]", "[{}]"]) {
      expect(refusal(of("query", `, "query_embeddings": ${wrong}`))).toBe(
        "query_embeddings is a list of lists of numbers, none of them empty. Nothing was sent.",
      );
    }
  });
});

describe("the bounds of a text", () => {
  test("1 MiB and 100 levels", () => {
    const long = (length: number) => {
      const start = '{"get": {"collection": "docs", "where": {"k": "';
      return `${start}${"x".repeat(length - start.length - 4)}"}}}`;
    };
    expect(read(long(1_048_576)).operation).toBe("get");
    expect(refusal(long(1_048_577))).toBe(
      "The text is longer than 1 MiB, the most the editor sends. Nothing was sent.",
    );
    expect(refusal(`{"get": ${"[".repeat(200)}${"]".repeat(200)}}`)).toBe(
      "The JSON request is nested deeper than 100 levels. Nothing was sent.",
    );
    // Its length bounds how many values it holds.
    expect(read(`{"get":{"collection":"docs","where":{"$and":[${'{"1":1},'.repeat(120_000)}{}]}}}`).operation).toBe(
      "get",
    );
  });
});
