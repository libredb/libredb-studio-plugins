/** The cells of a result and the types above them: no digit is lost, and what does not fit its type stays a text. */
import { describe, expect, test } from "bun:test";
import { NotJson } from "../../src/answer";
import { cellOf, typeText } from "../../src/values";
import { type } from "../helpers/fake-dremio";

describe("a cell", () => {
  test.each([
    ["null", "BIGINT", null],
    ["1", "INTEGER", 1],
    ["9007199254740991", "BIGINT", Number.MAX_SAFE_INTEGER],
    ["9223372036854775807", "BIGINT", "9223372036854775807"],
    ["-0", "INTEGER", "-0"],
    ["1.10", "DECIMAL", "1.10"],
    ["12345678901234567890123456789012345678", "DECIMAL", "12345678901234567890123456789012345678"],
    ["0E-38", "DECIMAL", `0.${"0".repeat(38)}`],
    ["1E-38", "DECIMAL", `0.${"0".repeat(37)}1`],
    ["-1.25E+3", "DECIMAL", "-1250"],
    ["12.5e-1", "DECIMAL", "1.25"],
    ["1E+999999", "DECIMAL", "1E+999999"],
    ["1.5", "DOUBLE", 1.5],
    ["1E+3", "DOUBLE", 1_000],
    ["1e999", "DOUBLE", "1e999"],
    ['"NaN"', "DOUBLE", "NaN"],
    ['"-Infinity"', "FLOAT", "-Infinity"],
    ["true", "BOOLEAN", true],
    ["false", "BOOLEAN", false],
    ["true", "VARCHAR", "true"],
    ['""', "VARCHAR", ""],
    ['"2026-01-02 03:04:05.000"', "TIMESTAMP", "2026-01-02 03:04:05.000"],
    ['"a\\u4e16\\n"', "VARCHAR", "a\u4e16\n"],
    ["5", "SOMETHING", "5"],
    // A list and an object are the text the server wrote.
    ['[1.50, {"a":9007199254740993}]', "LIST", '[1.50, {"a":9007199254740993}]'],
    ['{"__proto__":{"b":1.0}}', "STRUCT", '{"__proto__":{"b":1.0}}'],
  ])("%s of %s", (literal, name, cell) => {
    expect(cellOf(literal, name)).toEqual(cell);
  });

  test.each(["nope", "01", "1.", "+1", "NaN", "'a'", "tru"])("%s is no JSON", (literal) => {
    expect(() => cellOf(literal, "DOUBLE")).toThrow(NotJson);
  });
});

describe("a type", () => {
  const list = (inner: unknown) => type("LIST", { subSchema: [{ type: inner }] });
  test.each([
    [type("DECIMAL", { precision: 38, scale: 2 }), "DECIMAL(38,2)"],
    [type("DECIMAL"), "DECIMAL"],
    [list(type("VARCHAR")), "LIST<VARCHAR>"],
    [
      type("STRUCT", {
        subSchema: [
          { name: "a", type: type("BIGINT") },
          { name: "b", type: list(type("DATE")) },
        ],
      }),
      "STRUCT<a BIGINT, b LIST<DATE>>",
    ],
    [list(list(list(list(type("DATE"))))), "LIST<LIST<LIST<LIST<...>>>>"],
    [undefined, ""],
    [{ name: 1 }, ""],
  ])("%j", (stated, text) => {
    expect(typeText(stated)).toBe(text);
  });

  test("of very many members is cut", () => {
    const subSchema = Array.from({ length: 100_000 }, (_, at) => ({ name: `member_${at}`, type: type("BIGINT") }));
    const text = typeText(type("STRUCT", { subSchema }));
    expect(text).toHaveLength(503);
    expect(text).toEndWith("...");
  });
});
