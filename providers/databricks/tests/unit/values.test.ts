/** What a text on the wire becomes: a number or a boolean only where nothing is lost. */
import { expect, test } from "bun:test";
import { cellOf } from "../../src/values";

test.each([
  ["LONG", "9007199254740991", 9_007_199_254_740_991],
  ["LONG", "9007199254740992", "9007199254740992"],
  ["LONG", "-9223372036854775808", "-9223372036854775808"],
  ["INT", "-7", -7],
  ["SHORT", "0", 0],
  ["BYTE", "127", 127],
  ["INT", "", ""],
  ["INT", "0x10", "0x10"],
  ["INT", " 1", " 1"],
  ["DOUBLE", "1.5", 1.5],
  ["DOUBLE", "1.0E-5", 0.000_01],
  ["FLOAT", "-0.25", -0.25],
  ["DOUBLE", "NaN", "NaN"],
  ["DOUBLE", "Infinity", "Infinity"],
  ["DOUBLE", "1e999", "1e999"],
  ["DECIMAL", "123456789012345678901234567890.12345678", "123456789012345678901234567890.12345678"],
  ["DECIMAL", "1.10", "1.10"],
  ["BOOLEAN", "true", true],
  ["BOOLEAN", "false", false],
  ["BOOLEAN", "TRUE", "TRUE"],
  ["TIMESTAMP", "2021-06-15T12:34:56.789-07:00", "2021-06-15T12:34:56.789-07:00"],
  ["STRUCT", '{"a":"1"}', '{"a":"1"}'],
  ["STRING", "", ""],
  ["", "1", "1"],
])("%s %p", (type, text, cell) => {
  expect(cellOf(text, type)).toBe(cell);
});
