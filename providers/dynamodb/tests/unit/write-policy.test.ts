/** The one gate of a write: every operation and every verb, with and without the connection's read-only mode. */
import { expect, test } from "bun:test";
import { type EditorRequest, readRequest } from "../../src/request";
import { refuseWrite } from "../../src/write-policy";

const json = (operation: string) => `{"${operation}": {"TableName": "t"}}`;

function read(text: string): EditorRequest {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  return request;
}

test.each([json("GetItem"), json("Query"), json("Scan"), "SELECT * FROM t"])("%s reads, and may on both", (text) => {
  expect(refuseWrite(read(text), true)).toBeUndefined();
  expect(refuseWrite(read(text), false)).toBeUndefined();
});

test.each([
  ["PutItem", json("PutItem")],
  ["UpdateItem", json("UpdateItem")],
  ["DeleteItem", json("DeleteItem")],
  ["INSERT", "insert into t value {'a': 1}"],
  ["UPDATE", "/* a */ (update t set a = 1)"],
  ["DELETE", "-- a\ndelete from t"],
])("%s writes, and may not on a read-only connection", (name, text) => {
  expect(refuseWrite(read(text), true)).toBe(
    `${name} writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.`,
  );
  expect(refuseWrite(read(text), false)).toBeUndefined();
});
