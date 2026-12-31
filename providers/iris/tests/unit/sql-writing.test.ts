/** The cells of an export that the generic writer would write as something the server does not read. */
import { expect, test } from "bun:test";
import { irisLiteral } from "../../src/sql-writing";

const scalar = String;

test.each([
  [true, "BIT", "1"],
  [false, "BIT", "0"],
  ["2026-01-31", "DATE", "CAST('2026-01-31' AS DATE)"],
  ["12:34:56", "time", "CAST('12:34:56' AS TIME)"],
  ["12:34:56.789", "TIME", "CAST('12:34:56.789' AS TIME)"],
  [new Uint8Array([1]), "VARBINARY(50)", { unwritable: "a binary value" }],
  ["(stream, not shown)", "LONGVARBINARY", { unwritable: "a binary value" }],
  ["a'b", "DATE", null],
  ["2026-01-31", "VARCHAR(10)", null],
  ["2026-01-31 10:20:30", "TIMESTAMP", null],
  [5, "INTEGER", null],
  ["x", null, null],
] as const)("%p of a column %p", (value, declared, literal) => {
  expect(irisLiteral(value, declared, scalar as never)).toEqual(literal);
});
