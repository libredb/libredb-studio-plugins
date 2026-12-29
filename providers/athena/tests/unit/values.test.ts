/** A value becomes a number or a boolean where that loses nothing, and stays the text it was sent as everywhere else. */
import { describe, expect, test } from "bun:test";
import { cellOf, typeNameOf } from "../../src/values";

describe("a cell", () => {
  test.each([
    ["7", "integer", 7],
    ["-128", "tinyint", -128],
    ["9007199254740991", "bigint", 9_007_199_254_740_991],
    ["9007199254740992", "bigint", "9007199254740992"],
    ["-9223372036854775808", "bigint", "-9223372036854775808"],
    ["", "bigint", ""],
    ["1.5", "integer", "1.5"],
    ["0x10", "int", "0x10"],
    ["1.5", "double", 1.5],
    ["1.0E10", "double", 1e10],
    ["1.", "real", 1],
    ["", "double", ""],
    [" ", "double", " "],
    ["NaN", "double", "NaN"],
    ["-Infinity", "real", "-Infinity"],
    ["1e999", "double", "1e999"],
    ["true", "boolean", true],
    ["false", "boolean", false],
    ["TRUE", "boolean", "TRUE"],
    ["9007199254740993.10", "decimal", "9007199254740993.10"],
    ["2026-01-02 03:04:05.678", "timestamp", "2026-01-02 03:04:05.678"],
    ["00 ff", "varbinary", "00 ff"],
    ["[1, 2]", "array", "[1, 2]"],
    ['{"a":1}', "json", '{"a":1}'],
    ["5", "varchar", "5"],
    ["5", "something new", "5"],
  ])("%j of %s", (text, type, cell) => {
    expect(cellOf(text, type)).toBe(cell);
  });

  test("a long run of digits costs no time", () => {
    const long = `${"1".repeat(65_536)}x`;
    const started = performance.now();
    for (const type of ["bigint", "double"]) expect(cellOf(long, type)).toBe(long);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

test("a decimal's type is shown with its precision and scale", () => {
  expect(typeNameOf({ Type: "decimal", Precision: 38, Scale: 9 })).toBe("decimal(38,9)");
  expect(typeNameOf({ Type: "decimal" })).toBe("decimal");
  expect(typeNameOf({ Type: "varchar", Precision: 2_147_483_647, Scale: 0 })).toBe("varchar");
  expect(typeNameOf({})).toBe("");
});
