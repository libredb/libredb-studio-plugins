/** What asks before it runs: each word that changes something, a call the package cannot follow, and no read. */
import { describe, expect, test } from "bun:test";
import { surrealqlConfirmation } from "../../src/confirmation";
import { READS } from "../helpers/statements";

const operations = (text: string) => {
  const reading = surrealqlConfirmation(text);
  return reading.kind === "operations" ? [...reading.operations].sort() : reading;
};

test.each(READS)("a read asks nothing: %s", (text) => {
  expect(operations(text)).toEqual([]);
});

test.each<[string, readonly string[]]>([
  ["DELETE a", ["DELETE"]],
  ["update a set n = 1; Remove Table b", ["REMOVE", "UPDATE"]],
  ["UPSERT a:1; ALTER TABLE b DROP; REBUILD INDEX i ON b", ["ALTER", "REBUILD", "UPSERT"]],
  ["KILL u'0195c1a0-0000-7000-8000-000000000000'; OPTION IMPORT", ["KILL", "OPTION"]],
  ["ACCESS a ON DATABASE PURGE EXPIRED", ["ACCESS"]],
  ["CREATE a; INSERT INTO b (x, y) VALUES (1, 2); RELATE a:1->c->b:1", []],
  ["INSERT INTO b (x) VALUES (1) ON DUPLICATE KEY UPDATE x = 2", ["UPDATE"]],
  ["DEFINE TABLE a; DEFINE FIELD b ON a", []],
  ["DEFINE TABLE OVERWRITE a", ["DEFINE"]],
  ["DEFINE FUNCTION fn::a::b($x: int) { RETURN $x }", []],
  ["DEFINE FUNCTION OVERWRITE fn::a() { RETURN 1 }", ["DEFINE"]],
  ["DEFINE FUNCTION IF NOT EXISTS fn::a() { RETURN fn::b() }", ["FUNCTION"]],
  ["RETURN fn::a()", ["FUNCTION"]],
  ["CREATE a SET x = http::get('y')", ["FUNCTION"]],
  ["RETURN sleep(1s)", ["FUNCTION"]],
  ["RETURN f'b:/a'.delete()", ["FUNCTION"]],
  ["RETURN function() { return 1 }", ["FUNCTION"]],
  ["RETURN `http`::get('y')", ["UNREAD"]],
  ["RETURN 'a", ["UNREAD"]],
  ["DELETE a; RETURN 'b", ["DELETE", "UNREAD"]],
  ["SELECT a.delete, { update: 1 } FROM b", []],
  ["RETURN r'a:[DELETE b]'", ["DELETE"]],
  ["RETURN r\"a:[r'b:[REMOVE TABLE c, UPDATE d]']\"", ["REMOVE", "UPDATE"]],
  ["SELECT * FROM a FETCH b, $c", ["UNREAD"]],
  ["SELECT * OMIT $c FROM a", ["UNREAD"]],
])("%s", (text, asked) => {
  expect(operations(text)).toEqual([...asked]);
});

describe("on a read-only connection", () => {
  const reading = (text: string) => surrealqlConfirmation(text, { readOnly: true } as never);

  test("a text that would not run answers why", () => {
    expect(reading("DELETE a")).toMatchObject({
      kind: "refusal",
      sentence: expect.stringContaining("DELETE is not a read."),
    });
    expect(reading("USE NS `\u00fc`; RETURN 1")).toMatchObject({ kind: "refusal" });
  });

  test("a read behind a USE asks nothing", () => {
    expect(reading("USE NS a DB b; SELECT * FROM c")).toEqual({ kind: "operations", operations: [] });
  });
});
