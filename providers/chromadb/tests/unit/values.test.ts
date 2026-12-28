/** A value of a record as a cell: that no digit of a number is lost. */
import { expect, test } from "bun:test";
import { memberOf, parseExact } from "../../src/answer";
import { cellOf } from "../../src/values";

const cell = (text: string) => cellOf(memberOf(parseExact(`{"v":${text}}`), "v"));

test.each([
  ["1", 1],
  ["9007199254740992", "9007199254740992"],
  ["9007199254740993", "9007199254740993"],
  ["-9223372036854775808", "-9223372036854775808"],
  ["9223372036854775807", "9223372036854775807"],
  ["1e+21", 1e21],
  ["1.5e-10", 1.5e-10],
  ["true", true],
  ["null", null],
  ['"9007199254740993"', "9007199254740993"],
  ["[0.1,2]", [0.1, 2]],
])("%s", (text, value) => {
  expect(cell(text)).toEqual({ value });
});

test("a list that holds a long integer goes with its own text", () => {
  const text = '[9007199254740993,1,"9007199254740993"]';
  expect(cell(text)).toEqual({ value: ["9007199254740993", 1, "9007199254740993"], text });
});
