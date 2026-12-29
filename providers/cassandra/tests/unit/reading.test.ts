/**
 * Which statements may be sent for a second time: the ones whose first word is one of a statement that reads. And which
 * may group their rows.
 */
import { describe, expect, test } from "bun:test";
import { mayGroup, onlyReads } from "../../src/reading";

describe("a statement that only reads", () => {
  test.each([
    "SELECT * FROM t",
    "select json * from t",
    "  \n\tSelect 1 FROM t",
    "-- a note\nSELECT * FROM t",
    "// a note\nSELECT * FROM t",
    "/* DELETE FROM t */ SELECT * FROM t",
    "LIST ROLES",
    "list all permissions of a",
    "DESCRIBE KEYSPACES",
    "desc table app.t",
  ])("%s", (statement) => {
    expect(onlyReads(statement)).toBe(true);
  });

  test.each([
    "INSERT INTO t (a) VALUES (1) IF NOT EXISTS",
    "UPDATE t SET a = 1 WHERE b = 2 IF a = 3",
    "DELETE FROM t WHERE a = 1 IF EXISTS",
    "BEGIN BATCH INSERT INTO t (a) VALUES (1) APPLY BATCH",
    "/* SELECT */ DELETE FROM t WHERE a = 1",
    "-- SELECT\nTRUNCATE t",
    "SELECTED",
    '"SELECT"',
    "(SELECT * FROM t)",
    "/* SELECT * FROM t",
    "",
    "   ",
  ])("not %p", (statement) => {
    expect(onlyReads(statement)).toBe(false);
  });
});

test.each([
  ["SELECT a, max(b) FROM t GROUP BY a", true],
  ["select a, max(b) from t where c = 1 group/* */by a allow filtering", true],
  ["SELECT max(b) FROM t GROUP -- by the key\n // of it\n BY a", true],
  ["SELECT group, max(b) FROM t GROUP BY a", true],
  ["SELECT max(b) FROM t WHERE c = '\\' GROUP BY a", true],
  ['SELECT max("b\\") FROM t GROUP BY a', true],
  ["SELECT group FROM t", false],
  ["SELECT group, by FROM t", false],
  ["SELECT a FROM t WHERE group = 1 ORDER BY b", false],
  ["SELECT a FROM t GROUP", false],
  ["SELECT max(b) FROM t", false],
  ['SELECT "GROUP BY" FROM t', false],
  ["SELECT a FROM t WHERE b = 'GROUP BY' -- GROUP BY a", false],
  ["SELECT a FROM groups", false],
])("%p may group its rows: %p", (statement, expected) => {
  expect(mayGroup(statement)).toBe(expected);
});
