/** What the editor's text is read as, and what it is refused for before anything is sent. */
import { describe, expect, test } from "bun:test";
import { EDITOR_OPERATIONS } from "../../src/operations";
import { readRequest } from "../../src/request";

const refused = (text: string) => {
  const reading = readRequest(text);
  if (!("refusal" in reading)) throw new Error(`read as ${JSON.stringify(reading)}`);
  expect(reading.refusal).toEndWith("Nothing was sent.");
  return reading.refusal;
};
const NOT_A_REQUEST =
  'The editor takes PartiQL, or one JSON request such as {"Scan": {"TableName": "Orders", "Limit": 50}}. Nothing was sent.';

test("a JSON request is its operation and its body", () => {
  expect(readRequest(' \n{"Scan": {"TableName": "a.b-c", "Limit": 1}} ')).toEqual({
    form: "json",
    operation: "Scan",
    body: { TableName: "a.b-c", Limit: 1 },
    writes: false,
  });
  expect(readRequest('{"PutItem": {"TableName": "t", "Item": {"n": {"N": "9007199254740993"}}}}')).toMatchObject({
    operation: "PutItem",
    writes: true,
  });
});

test("every member of the table is taken, and each operation says whether it writes", () => {
  for (const [operation, { members, writes }] of Object.entries(EDITOR_OPERATIONS)) {
    const body = Object.fromEntries(members.map((name) => [name, name === "Limit" ? 1 : "x"]));
    expect(readRequest(JSON.stringify({ [operation]: body }))).toMatchObject({ form: "json", operation, writes });
  }
});

test("any other text is PartiQL, sent as it was written", () => {
  const statement = " -- a\nselect * from t ";
  expect(readRequest(statement)).toEqual({ form: "partiql", statement, verb: "SELECT", writes: false });
  for (const verb of ["INSERT", "UPDATE", "DELETE"]) {
    expect(readRequest(`${verb} x`)).toMatchObject({ verb, writes: true });
  }
  expect(refused("drop table t")).toContain("starts with SELECT");
  expect(refused("[1]")).toContain("starts with SELECT");
});

test("a PartiQL text is at most the 8,192 characters a server takes", () => {
  const text = (length: number) => `SELECT ${"x".repeat(length - 7)}`;
  expect(readRequest(text(8_192))).toMatchObject({ form: "partiql" });
  expect(refused(text(8_193))).toBe(
    "A PartiQL statement holds at most 8,192 characters, and this one has 8,193. Nothing was sent.",
  );
});

test("a text over 1 MiB is not read", () => {
  const item = (bytes: number) => `{"PutItem": {"TableName": "t", "Item": {"a": {"S": "${"é".repeat(bytes / 2)}"}}}}`;
  expect(readRequest(item(1_048_000))).toMatchObject({ form: "json" });
  expect(refused(item(1_048_576))).toContain("1 MiB");
});

describe("a JSON text that is no request", () => {
  test.each(["", "  ", "{", "{}", '{"Scan": 1}', '{"Scan": null}', '{"Scan": []}', '{"Scan": {}, "Query": {}}'])(
    "%j",
    (text) => {
      expect(refused(text)).toBe(NOT_A_REQUEST);
    },
  );

  test("nested past what any item holds, without a parse", () => {
    expect(refused(`{"Scan": {"TableName": "t", "Key": ${"[".repeat(300)}${"]".repeat(300)}}}`)).toBe(NOT_A_REQUEST);
    expect(refused(`{"Scan": ${"[".repeat(500_000)}`)).toBe(NOT_A_REQUEST);
  });

  test("another operation, one in another case, and names an object has by itself", () => {
    for (const name of ["scan", "DeleteTable", "ExecuteStatement", "ListTables", "__proto__", "constructor"]) {
      expect(refused(`{"${name}": {"TableName": "t"}}`)).toBe(
        `${name} is not an operation the editor sends. It sends GetItem, Query, Scan, PutItem, UpdateItem and DeleteItem. Nothing was sent.`,
      );
    }
  });

  test("a member the operation does not have", () => {
    for (const name of ["Limits", "limit", "ReturnConsumedCapacity", "__proto__", "toString"]) {
      expect(refused(`{"Scan": {"TableName": "t", "${name}": 1}}`)).toBe(
        `Scan takes no member ${name} here. A server ignores a member it does not know. Nothing was sent.`,
      );
    }
    expect(refused('{"GetItem": {"TableName": "t", "Limit": 1}}')).toContain("GetItem takes no member Limit");
  });

  test("a member an expression replaced names the expression", () => {
    expect(refused('{"Scan": {"TableName": "t", "ScanFilter": {}}}')).toBe(
      "Scan takes no member ScanFilter here: write FilterExpression in its place. Nothing was sent.",
    );
  });

  test("a repeated key, at any depth", () => {
    for (const text of [
      '{"Scan": {"TableName": "a"}, "Scan": {"TableName": "b"}}',
      '{"Scan": {"TableName": "a", "TableName": "b"}}',
      '{"DeleteItem": {"TableName": "a", "Key": {"id": {"S": "1"}, "\\u0069d": {"S": "2"}}}}',
    ]) {
      expect(refused(text)).toBe("The JSON request names one member twice. Nothing was sent.");
    }
  });

  test("a number that is not written as a text, wherever it stands", () => {
    const sentence =
      'A number inside a request is written as a text, such as {"N": "12"}, because a JSON number may lose digits. Nothing was sent.';
    for (const text of [
      '{"DeleteItem": {"TableName": "t", "Key": {"id": {"N": 9007199254740993}}}}',
      '{"PutItem": {"TableName": "t", "Item": {"id": {"N": 12345678901234567890123}}}}',
      '{"PutItem": {"TableName": "t", "Item": {"id": {"S": 12345678901234567890}}}}',
      '{"PutItem": {"TableName": "t", "Item": {"id": {"NS": [1, 2]}}}}',
      '{"PutItem": {"TableName": "t", "Item": {"id": {"M": {"a": {"N": 1}}}}}}',
      '{"PutItem": {"TableName": "t", "Item": {"id": {"L": [{"S": "a"}, {"N": 1}]}}}}',
      '{"Query": {"TableName": "t", "ExpressionAttributeValues": {":a": {"N": 1}}}}',
      '{"Scan": {"TableName": "t", "ExclusiveStartKey": {"Limit": 1}}}',
      '{"Scan": {"TableName": "t", "ConsistentRead": 1}}',
    ]) {
      expect(refused(text)).toBe(sentence);
    }
    const counts = { TableName: "t", Limit: 5, Segment: 0, TotalSegments: 4 };
    expect(readRequest(JSON.stringify({ Scan: counts }))).toMatchObject({ body: counts });
  });

  test("no table, or a Limit that is no count", () => {
    for (const body of ["{}", '{"TableName": ""}', '{"TableName": 1}']) {
      expect(refused(`{"Scan": ${body}}`)).toBe("Scan needs TableName, the table's name as a text. Nothing was sent.");
    }
    for (const limit of ["0", "-1", "1.5", '"5"', "null", "1e400"]) {
      expect(refused(`{"Scan": {"TableName": "t", "Limit": ${limit}}}`)).toBe(
        "Limit is a whole number from 1. Nothing was sent.",
      );
    }
  });
});

test("a name from the text is shown on one line, cut, and with nothing hidden in it", () => {
  const sentence = refused(JSON.stringify({ [`a\n\u202e${"x".repeat(500)}`]: {} }));
  expect(sentence).toStartWith("a\\u000a\\u202exxx");
  expect(sentence.length).toBeLessThan(220);
});
