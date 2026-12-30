/** What an edited cell of the grid is written as: what its column holds, and never a text in the place of a number. */
import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { harperBoundEdit } from "../../src/cell-edit";
import record from "../../src/index";
import { rowsIn, shownRows } from "../../src/rows";

const bind = () => {
  throw new Error("Harper takes no bound value");
};

test.each([
  ["6", "Long", "6"],
  [" -6 ", "Long", "-6"],
  ["1.5", "Float", "1.5"],
  ["1.5", "Long", "1.5"],
  ["7", "BigInt", "7"],
  ["true", "Boolean", "TRUE"],
  ["False", "Boolean", "FALSE"],
  // Each of these is written as the text it is.
  ["9223372036854775807", "BigInt", null],
  ["six", "Long", null],
  ["1e3", "Float", null],
  [".5", "Float", null],
  ["1; DELETE FROM t", "Long", null],
  ["1", "Boolean", null],
  ["6", null, null],
  ["true", null, null],
])("%j in a column of %s", (text, declared, written) => {
  expect(harperBoundEdit(text, declared, bind)).toBe(written);
});

test.each(["Any", "Bytes", "Mixed"])("nothing is written to a column of %s", (declared) => {
  const { type, reason } = (manifest.engines[0] as (typeof manifest.engines)[0]).safeguards.inlineEditRefusedColumns;
  expect(new RegExp(type).test(declared)).toBe(true);
  expect(() => harperBoundEdit("6", declared, bind)).toThrow(reason);
});

test("the manifest names it, and the record serves it", () => {
  const { sqlWriting } = manifest.engines[0] as (typeof manifest.engines)[0];
  expect(sqlWriting.inlineEdit.boundEdit).toBe("harperBoundEdit");
  expect(record.functions).toEqual({ harper: { harperBoundEdit } });
});

describe("the type of a column", () => {
  const typeOf = (values: readonly unknown[]) =>
    shownRows(rowsIn(JSON.stringify(values.map((value) => ({ a: value }))))).columns.map(({ type }) => type)[0];

  test.each([
    [[1, -5, null], "Long"],
    [[1, 0.5], "Float"],
    [[true, null, false], "Boolean"],
    [[1, { b: 1 }], "Any"],
    [["x", [1]], "Any"],
    [["x", "5"], undefined],
    [[1, "x"], "Mixed"],
    [[1, null, true], "Mixed"],
    [["x", { type: "Buffer", data: [1] }], "Mixed"],
    [[null], undefined],
    [[{ type: "Buffer", data: [1] }], "Bytes"],
  ])("of %j", (values, type) => {
    expect(typeOf(values)).toBe(type);
  });

  test("of numbers that JavaScript does not hold is one of numbers", () => {
    const typesOf = (text: string) => shownRows(rowsIn(text)).columns.map(({ type }) => type);
    expect(typesOf('[{"a":9007199254740993,"b":123456789012345678901,"c":1}]')).toEqual(["BigInt", "Float", "Long"]);
    expect(typesOf('[{"a":9007199254740993},{"a":1}]')).toEqual(["BigInt"]);
  });

  test("with values that no edit can write, or of more than one kind, is one the grid does not edit", () => {
    const refused = manifest.engines[0]?.safeguards.inlineEditRefusedColumns;
    for (const type of ["Any", "Bytes", "Mixed"]) expect(type).toMatch(new RegExp(refused?.type ?? "^$"));
    for (const type of ["Long", "Float", "BigInt", "Boolean"])
      expect(type).not.toMatch(new RegExp(refused?.type ?? ""));
  });
});
