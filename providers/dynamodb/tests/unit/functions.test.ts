/** The requests the tree writes: that each is one the editor's reader takes, and what a name can do to its text. */
import { expect, test } from "bun:test";
import { dynamodbSelect, dynamodbTable } from "../../src/functions";
import { readRequest } from "../../src/request";

const key = (name: string, type: string) => [{ name, type, nullable: false, isPrimary: true }];

function bodyOf(text: string) {
  const request = readRequest(text);
  if ("refusal" in request || request.form !== "json") throw new Error(`no JSON request: ${text}`);
  return request;
}

test("a click reads 50 items", () => {
  expect(dynamodbTable(["shop.Orders-2026"])).toBe('{"Scan": {"TableName": "shop.Orders-2026", "Limit": 50}}');
});

test("a generated query names the partition key by placeholders, with a value of its type", () => {
  expect(dynamodbSelect(["Orders"], key("customer", "S"))).toBe(`{
  "Query": {
    "TableName": "Orders",
    "KeyConditionExpression": "#pk = :pk",
    "ExpressionAttributeNames": { "#pk": "customer" },
    "ExpressionAttributeValues": { ":pk": { "S": "value" } }
  }
}`);
  expect(bodyOf(dynamodbSelect(["t"], key("n", "N"))).body.ExpressionAttributeValues).toEqual({ ":pk": { N: "0" } });
  expect(bodyOf(dynamodbSelect(["t"], key("b", "B"))).body.ExpressionAttributeValues).toEqual({
    ":pk": { B: "AA==" },
  });
});

test("without a key of a known type it is the click's request", () => {
  for (const columns of [undefined, [], key("a", "S | N")]) {
    expect(dynamodbSelect(["t"], columns)).toBe(dynamodbTable(["t"]));
  }
});

test("a name stays inside its quotes, and none of its characters is hidden", () => {
  const name = 'a"}}\n\\\u2028\u202e\u0085.status';
  const text = dynamodbSelect(["t"], key(name, "S"));
  expect(bodyOf(text).body.ExpressionAttributeNames).toEqual({ "#pk": name });
  expect(text).not.toMatch(/[\u2028\u202e\u0085]/);
});
