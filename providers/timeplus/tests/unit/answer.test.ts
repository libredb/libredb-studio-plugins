/** The shape of an answer: its head, its rows by name, its error, and the bounds it is read within. */
import { describe, expect, test } from "bun:test";
import { ask, exceptionOf, figureOf, headColumns, jsonOf, memberOf, parsed, rowsOf } from "../../src/answer";
import { captures, VERSIONS } from "../helpers/captures";

test.each(VERSIONS)("every captured list of Proton %s is one", (version) => {
  const lists = captures(version).filter(({ status, format }) => status === 200 && format === "JSONCompact");
  expect(lists.length).toBeGreaterThan(50);
  for (const { sql, text } of lists) {
    const body = jsonOf(text);
    const meta = headColumns(body) ?? [];
    expect(meta.length).toBeGreaterThan(0);
    // A list that names two columns the same has fewer names than cells.
    for (const row of rowsOf({ body }))
      expect(Object.keys(row).length).toBe(new Set(meta.map(({ name }) => name)).size);
    expect(exceptionOf(body) === undefined).toBe(!/throw_if|max_execution_time = 1/.test(sql));
  }
});

describe("another answer", () => {
  test.each([
    [undefined],
    [[]],
    [{}],
    [{ meta: [], data: 1 }],
    [{ meta: [1], data: [] }],
    [{ meta: [{ name: "a" }], data: [] }],
    [{ meta: [{ name: "a", type: "int8" }], data: [[1, 2]] }],
    [{ meta: [{ name: "a", type: "int8" }], data: [{ a: 1 }] }],
  ])("%j is none of Proton", async (body) => {
    expect(() => rowsOf({ body })).toThrow("The answer is not one of Timeplus Proton. Check Host and Port.");
    await expect(ask(async () => ({ body, bytes: 1 }), "SELECT 1")).rejects.toThrow("is not one of Timeplus Proton");
  });
});

test("a member is a value's own", () => {
  expect(memberOf({ a: 1 }, "a")).toBe(1);
  expect(memberOf({ a: 1 }, "toString")).toBeUndefined();
  expect(memberOf(null, "a")).toBeUndefined();
  expect(exceptionOf({ exception: 1 })).toBeUndefined();
});

test("a figure is a whole number that is exact", () => {
  expect([figureOf(7), figureOf("7"), figureOf("-9007199254740991")]).toEqual([7, 7, -9007199254740991]);
  for (const value of ["9007199254740992", "1.5", "", "1e3", 1.5, null, true, "0x1"])
    expect(figureOf(value)).toBeUndefined();
});

test("a text with more values or deeper lists than are read is refused before it is parsed", () => {
  const sentence =
    "The answer holds more than 2,000,000 values at once, or lists nested deeper than this package reads.";
  expect(() => parsed(`[${"1,".repeat(2_000_001)}1]`)).toThrow(sentence);
  expect(() => jsonOf(`${"[".repeat(1_001)}${"]".repeat(1_001)}`)).toThrow(sentence);
  expect(jsonOf("no json")).toBeUndefined();
});
