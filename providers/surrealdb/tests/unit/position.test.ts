/** A line and a column of the server's as a place in the text. */
import { expect, test } from "bun:test";
import { positionOf } from "../../src/position";

test.each([
  ["RETURN x x", 1, 10, 10],
  ["RETURN 1;\nRETURN x x", 2, 10, 20],
  ["RETURN '\u{1f600}' x x", 1, 12, 13],
  ["a", 1, 2, 2],
  ["a\r\nb", 2, 1, 4],
])("%j at %i:%i", (text, line, column, position) => {
  expect(positionOf(text, line, column)).toBe(position);
});

test.each([
  ["a line that is not there", 3, 1],
  ["a column past its line", 1, 4],
  ["a column past the text", 2, 4],
  ["line 0, as of the block around a text", 0, 1],
  ["column 0", 1, 0],
])("%s has no place", (_, line, column) => {
  expect(positionOf("ab\ncd", line, column)).toBeUndefined();
});
