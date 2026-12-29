/** The rules of written records and of a `delete`: that no request is sent whose answer would hide what it left out. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";

const refusal = (operation: string, rest: string): string | undefined => {
  const request = readRequest(`{"${operation}": {"collection": "docs", ${rest}}}`);
  return "refusal" in request ? request.refusal : undefined;
};
const IDS = "ids is a list of 1 to 1,000 texts of at least one character. Nothing was sent.";
const NO_CONDITION = "delete needs ids, or a where or where_document that names a condition. Nothing was sent.";
const many = (count: number, of: (at: number) => unknown) =>
  JSON.stringify(Array.from({ length: count }, (_, at) => of(at)));

describe.each(["add", "upsert", "update"])("%s", (operation) => {
  const records = (count: number) => `"ids": ${many(count, (at) => `r${at}`)}, "embeddings": ${many(count, () => [1])}`;

  test("takes 1 to 1,000 different ids of at least one character", () => {
    expect(refusal(operation, records(1_000))).toBeUndefined();
    for (const wrong of [records(0), records(1_001), '"ids": [""], "embeddings": [[1]]', '"embeddings": [[1]]']) {
      expect(refusal(operation, wrong)).toBe(IDS);
    }
    expect(refusal(operation, '"ids": ["a", "b", "\\u0061"], "embeddings": [[1], [2], [3]]')).toBe(
      "ids names a record twice. Nothing was sent.",
    );
  });

  test("each list has one entry for each id, of its own kind", () => {
    const with_ = (rest: string) => refusal(operation, `"ids": ["a", "b"], "embeddings": [[1], [2]], ${rest}`);
    expect(with_('"documents": ["one", null], "uris": [null, "u"], "metadatas": [{"k": null}, null]')).toBeUndefined();
    for (const name of ["documents", "uris", "metadatas"]) {
      expect(with_(`"${name}": [null]`)).toBe(`${name} must have one entry for each of ids. Nothing was sent.`);
      expect(with_(`"${name}": "x"`)).toStartWith(`${name} is a list of `);
      expect(with_(`"${name}": [null, 1]`)).toStartWith(`${name} is a list of `);
    }
    expect(with_('"metadatas": [null, []]')).toBe("metadatas is a list of JSON objects or null. Nothing was sent.");
    expect(refusal(operation, '"ids": ["a"], "embeddings": [[1], [2]]')).toStartWith("embeddings must have one entry");
    for (const wrong of ["[[]]", '[["1"]]', "[1]", "[[null]]"]) {
      expect(refusal(operation, `"ids": ["a"], "embeddings": ${wrong}`)).toBe(
        "embeddings is a list of lists of numbers, none of them empty. Nothing was sent.",
      );
    }
  });

  test("a whole number of metadata fits 64 bits, or the server would keep another one", () => {
    const with_ = (value: string) =>
      refusal(operation, `"ids": ["a"], "embeddings": [[1]], "metadatas": [{"n": ${value}}]`);
    for (const taken of ["9223372036854775807", "-9223372036854775808", "-0", "1e30", '"9223372036854775808"', "1.5"]) {
      expect(with_(taken)).toBeUndefined();
    }
    for (const past of ["9223372036854775808", "-9223372036854775809", "[1, 9223372036854775808]", "9".repeat(5_000)]) {
      expect(with_(past)).toBe(
        "metadatas holds a whole number past 64 bits, which the server would keep as a rounded decimal. Write it as a text. Nothing was sent.",
      );
    }
  });
});

test("a number that no 32 bit float holds is in no embedding", () => {
  for (const value of ["1e39", "-3.5e38", "1e400"]) {
    for (const operation of ["add", "update", "upsert"]) {
      expect(refusal(operation, `"ids": ["a"], "embeddings": [[1, ${value}]]`)).toBe(
        "embeddings holds a number past 32 bit floats, in which the server keeps them. Nothing was sent.",
      );
    }
  }
  expect(refusal("add", '"ids": ["a"], "embeddings": [[3.4028234e38, 1e-50]]')).toBeUndefined();
});

test("add and upsert need embeddings, also none that is null", () => {
  for (const operation of ["add", "upsert"]) {
    for (const rest of ['"documents": ["one"]', '"embeddings": null']) {
      expect(refusal(operation, `"ids": ["a"], ${rest}`)).toBe(
        `${operation} needs embeddings, one list of numbers for each of ids: the server does not make them from documents. Nothing was sent.`,
      );
    }
    expect(refusal(operation, '"ids": ["a", "b"], "embeddings": [[1], null]')).toStartWith("embeddings is a list of");
  }
});

test("update needs one list beside ids, and leaves an embedding that is null as it is", () => {
  expect(refusal("update", '"ids": ["a"]')).toBe(
    "update needs embeddings, documents, metadatas or uris beside ids. Nothing was sent.",
  );
  expect(refusal("update", '"ids": ["a", "b"], "embeddings": [null, [1]]')).toBeUndefined();
  expect(refusal("update", '"ids": ["a"], "documents": ["one"]')).toBeUndefined();
});

describe("a delete", () => {
  test.each([
    '"ids": ["a"]',
    '"where": {"k": 1}',
    '"where": {"k": ""}',
    '"where": {"$and": [{"k": 1}, {"$or": [{"a": {"$in": ["x"]}}]}]}',
    '"where_document": {"$contains": "x"}',
    '"where": {"#document": {"$contains": "x"}}',
    '"ids": ["a"], "where": {"k": 1}',
  ])("with a condition is sent: %s", (rest) => {
    expect(refusal("delete", rest)).toBeUndefined();
  });

  test.each([
    '"database": "d"',
    '"where": {}',
    '"where_document": {}',
    '"where": {"$and": []}',
    '"where": {"$or": []}',
    '"where": {"$and": [{}]}',
    '"where": {"$and": [{"$and": []}]}',
    '"where": {"$or": [{"k": 1}, {"$and": []}]}',
    '"where": {"$and": [{"k": 1}, {"$or": [{"$and": []}]}]}',
    '"where": {"\\u0024and": []}',
    '"where": {"k": {"$nin": []}}',
    '"where": {"k": {}}',
    '"where": {"#document": {"$contains": ""}}',
    '"where_document": {"$and": []}',
    '"where_document": {"$contains": ""}',
    '"where_document": {"$or": [{"$contains": "x"}, {"$contains": ""}]}',
    '"where_document": {"$and": [{"$contains": "x"}, {"$or": []}]}',
    '"ids": ["a"], "where": {}',
    '"where": {"k": 1}, "where_document": {}',
  ])("that names none, whole or in a part, is not: %s", (rest) => {
    expect(refusal("delete", rest)).toBe(NO_CONDITION);
  });

  test.each([
    '"where_document": {"$contains": "%"}',
    '"where_document": {"$contains": "user_id"}',
    '"where_document": {"$not_contains": "100%"}',
    '"where_document": {"$contains": "\\u0000"}',
    '"where_document": {"$not_contains": "a\\u0000b"}',
    '"where_document": {"$regex": "a\\u0000"}',
    '"where_document": {"$not_regex": "\\u0000"}',
    '"where_document": {"$or": [{"$contains": "x"}, {"$and": [{"$contains": "\\u0025"}]}]}',
    '"where": {"#document": {"$contains": "_"}}',
    '"where": {"$and": [{"k": 1}, {"#document": {"$not_contains": "a_b"}}]}',
    '"ids": ["a"], "where_document": {"$contains": "%"}',
  ])("by a text that a release reads as a pattern is not sent: %s", (rest) => {
    expect(refusal("delete", rest)).toBe(
      "delete takes no %, _ or U+0000 in the text of a document, since not every release of Chroma reads them as they are written. Read the records, and delete them by ids. Nothing was sent.",
    );
  });

  test.each([
    '"where": {"k": {"$contains": "a_b%"}}',
    '"where": {"a_b": "%"}',
    '"where_document": {"$regex": "a_b%"}',
    '"where_document": {"$not_regex": "a_b%"}',
    '"ids": ["a_b%"]',
  ])("by the same characters elsewhere is: %s", (rest) => {
    expect(refusal("delete", rest)).toBeUndefined();
  });

  test("a read takes them, since what it answers is seen", () => {
    expect(refusal("get", '"where_document": {"$contains": "a_b%"}')).toBeUndefined();
  });

  test("its ids are those of a write", () => {
    expect(refusal("delete", '"ids": []')).toBe(IDS);
    expect(refusal("delete", '"ids": [], "where": {"k": 1}')).toBe(IDS);
    expect(refusal("delete", '"ids": null')).toBe(IDS);
    expect(refusal("delete", '"ids": ["a", "a"]')).toBe("ids names a record twice. Nothing was sent.");
    expect(refusal("delete", '"where": null')).toBe("where is a JSON object. Nothing was sent.");
  });
});
