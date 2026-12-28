/** What the editor asks before it runs a text, with and without what Studio tells of the connection. */
import { expect, test } from "bun:test";
import { confirmationConnection, type ConfirmationReading } from "@libredb/provider-sdk/calls";
import { dynamodbConfirmation } from "../../src/confirmation";

const connection = (readOnly: boolean) =>
  confirmationConnection({ readOnly, fieldClasses: [], hostPathFields: [], values: {} });
const asks = (...operations: string[]): ConfirmationReading => ({ kind: "operations", operations });

test.each([
  ['{"GetItem": {"TableName": "t"}}', asks()],
  ['{"Query": {"TableName": "t"}}', asks()],
  ['{"Scan": {"TableName": "t"}}', asks()],
  ["SELECT * FROM t", asks()],
])("%s asks nothing", (text, reading) => {
  expect(dynamodbConfirmation(text)).toEqual(reading);
  expect(dynamodbConfirmation(text, connection(true))).toEqual(reading);
});

test.each([
  ['{"PutItem": {"TableName": "t"}}', asks("PutItem")],
  ['{"PutItem": {"TableName": "t", "ConditionExpression": "attribute_not_exists(id)"}}', asks("PutItem")],
  ['{"UpdateItem": {"TableName": "t"}}', asks("UpdateItem")],
  ['{"DeleteItem": {"TableName": "t"}}', asks("DeleteItem")],
  ["update t set a = 1", asks("UPDATE")],
  ["(DELETE FROM t)", asks("DELETE")],
  // A server refuses it where the item exists, so it changes nothing that is there.
  ["INSERT INTO t VALUE {'a': 1}", asks()],
])("%s asks by its name, and is refused on a read-only connection", (text, reading) => {
  expect(dynamodbConfirmation(text)).toEqual(reading);
  expect(dynamodbConfirmation(text, connection(false))).toEqual(reading);
  const refused = dynamodbConfirmation(text, connection(true));
  expect(refused.kind).toBe("refusal");
  expect(JSON.stringify(refused)).toContain("this connection is read-only");
});

test("a text that is no request is refused in the reader's words", () => {
  const refusal = { kind: "refusal", sentence: expect.stringContaining("Nothing was sent.") };
  const rounded = '{"DeleteItem": {"TableName": "t", "Key": {"id": {"N": 9007199254740993}}}}';
  for (const text of [
    rounded,
    "",
    "DROP TABLE t",
    '{"DeleteTable": {"TableName": "t"}}',
    "/* /* */ SELECT */ DELETE FROM t",
  ]) {
    expect(dynamodbConfirmation(text)).toEqual(refusal as never);
  }
});
