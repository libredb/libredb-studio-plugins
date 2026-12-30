import { describe, expect, test } from "bun:test";
import { cellOf, columnsOf } from "../../src/values";

describe("a bare word of an answer", () => {
  test.each([
    ["0", 0],
    ["-0", -0],
    ["9007199254740991", 9_007_199_254_740_991],
    ["9007199254740992", "9007199254740992"],
    ["9007199254740993", "9007199254740993"],
    ["-9007199254740993", "-9007199254740993"],
    ["9223372036854775807", "9223372036854775807"],
    ["-9223372036854775808", "-9223372036854775808"],
    ["18446744073709551615", "18446744073709551615"],
    ["1.500000", 1.5],
  ])("%s in a column of whole numbers", (word, cell) => {
    expect(cellOf(word, "long long")).toBe(cell);
  });

  test("a float is the number the server rounded, however many digits it wrote", () => {
    expect(cellOf("300000000549775575777803994281145270272.000000", "float")).toBe(3.0000000054977558e38);
    expect(cellOf("9007199254740993", "double")).toBe(9_007_199_254_740_992);
    expect(cellOf(`${"9".repeat(320)}.0`, "double")).toBe(`${"9".repeat(320)}.0`);
  });

  test("null and what is no number are themselves, and nothing else is", () => {
    expect(["null", "inf", "-inf", "nan", "-nan"].map((word) => cellOf(word, "float"))).toEqual([
      ...[null, "inf", "-inf", "nan", "nan"],
    ]);
    for (const word of ["", "true", "NaN", "1_0", "constructor", "0x1", "1,5"])
      expect(cellOf(word, "float")).toBeUndefined();
  });
});

test("columns have the server's word for their type, and each a name of its own", () => {
  const columns = [
    ...[
      { name: "id", type: "long long" },
      { name: "id", type: "long" },
      { name: "f", type: "float" },
    ],
    ...[
      { name: "m", type: "multi" },
      { name: "x", type: "<b>" },
      { name: "y", type: "constructor" },
    ],
  ];
  const read = columnsOf(columns);
  expect(read.map(({ type }) => type)).toEqual(["bigint", "integer", "float", "multi", "unknown", "constructor"]);
  expect(new Set(read.map(({ name }) => name)).size).toBe(6);
});
