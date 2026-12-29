/** What an exported INSERT writes for a cell: a literal of the column's type, or the reason its row is left out. */
import { expect, test } from "bun:test";
import { databricksLiteral } from "../../src/sql-writing";

const literal = (value: unknown, declared: string | null) => databricksLiteral(value, declared, () => "generic");

test.each([
  ["2021-06-15", "DATE", "DATE '2021-06-15'"],
  ["2021-06-15T12:34:56.789-07:00", "TIMESTAMP", "TIMESTAMP '2021-06-15T12:34:56.789-07:00'"],
  ["2021-06-15T12:34:56.789Z", "timestamp", "TIMESTAMP '2021-06-15T12:34:56.789Z'"],
  ["2021-06-15T12:34:56", "TIMESTAMP_NTZ", "TIMESTAMP_NTZ '2021-06-15T12:34:56'"],
  ["9007199254740993", "BIGINT", "9007199254740993"],
  ["-1.10", "DECIMAL(10,2)", "-1.10"],
  ["NaN", "DOUBLE", "CAST('NaN' AS DOUBLE)"],
  ["-Infinity", "FLOAT", "CAST('-Infinity' AS FLOAT)"],
  ["text", "STRING", null],
  [1, "INT", null],
  [true, "BOOLEAN", null],
  ["1; DROP TABLE t", "BIGINT", null],
  ["x", null, null],
])("%p of %p is %p", (value, declared, written) => {
  expect(literal(value, declared)).toBe(written);
});

test.each([
  ["2021-06-15' OR '1", "DATE"],
  ["2021-06-15T12:34:56", "TIMESTAMP"],
  [1, "TIMESTAMP"],
  ["[1]", "ARRAY<INT>"],
  ['{"a":1}', "STRUCT<a: INT>"],
  ["{}", "VARIANT"],
  ["00ff", "BINARY"],
])("%p of %p has no literal", (value, declared) => {
  expect(literal(value, declared)).toEqual({ unwritable: expect.stringMatching(/^a /) });
});
