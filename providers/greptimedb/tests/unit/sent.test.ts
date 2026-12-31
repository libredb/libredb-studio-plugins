/** What is sent for a typed text and for its plan, what is not sent at all, and where a fault is in what was typed. */
import { expect, test } from "bun:test";
import { sentOf } from "../../src/sent";

test("a text is sent as it was typed", () => {
  for (const text of ["SELECT 1", " \n-- a\nSELECT 'é' ;; \n", "; SELECT 1", "TQL EVAL (0, 1, '1s') up; b"]) {
    expect(sentOf(text, false).sql).toBe(text);
  }
});

test.each([
  ["SELECT 1", "EXPLAIN SELECT 1", "EXPLAIN"],
  ["-- a\n ; /* b */ select 1;", "-- a\n ; /* b */ EXPLAIN select 1;", "EXPLAIN"],
  ["(SELECT 1)", "EXPLAIN (SELECT 1)", "EXPLAIN"],
  ["explain ANALYZE SELECT 1", "explain ANALYZE SELECT 1", "EXPLAIN"],
  ["TQL EVAL (0, 1, '1s') up", "TQL EXPLAIN (0, 1, '1s') up", "TQL"],
  ["tql/**/evaluate (0, 1, '1s') eval", "tql/**/EXPLAIN (0, 1, '1s') eval", "TQL"],
  ["TQL ANALYZE (0, 1, '1s') up", "TQL ANALYZE (0, 1, '1s') up", "TQL"],
  ["DELETE FROM t", "EXPLAIN DELETE FROM t", "EXPLAIN"],
])("the plan of %j is asked for with %j", (text, sql, word) => {
  const sent = sentOf(text, true);
  expect([sent.sql, sent.word]).toEqual([sql, word]);
  expect(sent.pieces.text).toBe(sql);
});

test.each([
  ["", "The editor holds no statement. Nothing was sent."],
  [" \n\t", "The editor holds no statement. Nothing was sent."],
  ["-- a\n; /* b */ ;", "The editor holds no statement. Nothing was sent."],
  [
    "SELECT 1; SELECT 2",
    "This text holds 2 statements, and one is run at a time. Select one of them. Nothing was sent.",
  ],
  ["SELECT 1; ;SELECT 2; DROP TABLE t", "This text holds 3 statements, and one is run at a time."],
  ["SELECT '\ud800'", "The text holds half of a character, which cannot be sent as it is. Nothing was sent."],
  ["update t set a = 1", "GreptimeDB has no UPDATE. An INSERT with the same primary key and time replaces the row."],
  ["SELECT 'a", "A quote that opens in line 1 does not close. Nothing was sent."],
])("%j is not sent", (text, sentence) => {
  for (const isPlan of [false, true]) {
    expect(() => sentOf(text, isPlan)).toThrow(sentence);
    expect(() => sentOf(text, isPlan)).toThrow(expect.objectContaining({ kind: "refused-before-send" }));
  }
});

test("a text of 1 MiB is sent, and one byte more is not", () => {
  const text = `SELECT '${"é".repeat((1_048_576 - 10) / 2)}' `;
  expect(Buffer.byteLength(text)).toBe(1_048_576);
  expect(sentOf(text, false).sql).toBe(text);
  expect(() => sentOf(`${text} `, false)).toThrow("The text is larger than 1 MiB, the most one run takes.");
});

/** The place of `sign` in `text` as the server counts it. */
function placeOf(text: string, sign: string): readonly [number, number] {
  const lines = text.slice(0, text.indexOf(sign)).split("\n");
  return [lines.length, [...(lines.at(-1) as string)].length + 1];
}

test.each([
  "SELECT 1 ^",
  "^SELECT 1",
  "SELECT '\u{1f600}é' ^",
  "SELECT 1,\r\n '\u{1f600}' ^\n FROM t",
  "-- a\n SELECT\n ^",
  "TQL EVAL (^, 1, '1s') up",
  "/* a\n */ TQL EVAL (0, 1, '1s') ^",
])("a fault in %j is found where it was typed", (text) => {
  for (const isPlan of [false, true]) {
    const sent = sentOf(text, isPlan);
    expect(sent.positionOf(placeOf(sent.sql, "^"))).toBe(text.indexOf("^") + 1);
  }
});

test("a place that is not in the text is none, and one in what was added is where that stands", () => {
  const sent = sentOf(" SELECT 1\n", true);
  expect(sent.positionOf(undefined)).toBeUndefined();
  expect(sent.positionOf([3, 1])).toBeUndefined();
  expect(sent.positionOf([1, 40])).toBeUndefined();
  expect(sent.positionOf([1, 1])).toBe(1);
  expect(sent.positionOf([1, 4])).toBe(2);
  expect(sent.positionOf([1, 10])).toBe(2);
});
