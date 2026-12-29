/**
 * The cells of arrays, maps and rows, read from the text a server sends them as. The answers of `tests/fixtures/presto`
 * are held to what Trino 476 answered to the same statements, which sends the same values as JSON.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { containerReader } from "../../src/containers";
import { type Signature, type } from "../helpers/presto-coordinator";

/** What each statement of `containers.json` answers, by its name. */
const EXPECTED: Readonly<Record<string, unknown[]>> = {
  array: [[1, null], ["NaN", 1], ['a"b', "[1]", ""], [[1, 2], null], []],
  "scalar-elements": [['{"a":1}', '"x"'], ["AP8="], ["2026-12-28 01:02:03.000"], ["1.10"]],
  "row-in-map-in-row": [[1, ["x", "[1, 2]"], { k: [true, "v"] }]],
  maps: [[1, "x"], { a: null, b: "c" }, { "1": [1] }, {}, null],
  "four-deep": [[[[['deep "q"']]]]],
  "wide-numbers": [
    ["9223372036854775807", "-9223372036854775807"],
    [["9007199254740993"]],
    { "9007199254740993": ["9007199254740993"] },
  ],
  "other-elements": [["10.0.0.1"], ["AgwBAIADRAA="], ["3 00:00:00.000"], ["2026-12-28", null]],
};

interface Captured {
  readonly name: string;
  readonly columns: readonly { readonly typeSignature: unknown }[];
  readonly rows: string;
}

function captured(release: string): Captured[] {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/presto/${release}/containers.json`, import.meta.url), "utf8"),
  ) as Captured[];
}

/** `cell` as a column of `signature` answers it. */
function read(signature: unknown, cell: unknown): unknown {
  const reader = containerReader(signature);
  return reader === null ? cell : reader(cell);
}

describe.each(["0.300", "0.287"])("an answer of %s", (release) => {
  const answers = captured(release);

  test("has every statement", () => {
    expect(answers.map(({ name }) => name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  test.each(answers.map((answer) => [answer.name, answer] as const))("reads %s", (name, { columns, rows }) => {
    const [row] = JSON.parse(quoteUnsafeIntegers(rows)) as unknown[][];
    expect(row?.map((cell, at) => read(columns[at]?.typeSignature, cell))).toEqual(EXPECTED[name]!);
  });
});

const varchar = type("varchar");
const bigint = type("bigint");

describe("a cell", () => {
  test("of a type that holds no container has no reader", () => {
    for (const rawType of ["varchar", "json", "varbinary", "BingTile", "map_like"]) {
      expect(containerReader(type(rawType))).toBeNull();
    }
    for (const signature of [undefined, null, "array(varchar)", [], {}, { rawType: 1 }]) {
      expect(containerReader(signature)).toBeNull();
    }
  });

  test("keeps the text of an element that is no container, whatever it looks like", () => {
    expect(read(type("array", varchar), '["[1, 2]","{}"]')).toEqual(["[1, 2]", "{}"]);
    expect(read(type("array", type("json")), '["[1, 2]"]')).toEqual(["[1, 2]"]);
  });

  test.each([
    ["no JSON", type("array", bigint), "[1, 2"],
    ["an empty text", type("array", bigint), ""],
    ["an object for a list", type("array", bigint), '{"a":1}'],
    ["a list for a map", type("map", varchar, bigint), "[1]"],
    ["a number for a row", type("row", bigint), "1"],
    ["null written as text", type("map", varchar, bigint), "null"],
    ["null", type("array", bigint), null],
    ["a truth value", type("array", bigint), true],
  ])("that holds %s stays as it came", (_, signature, cell) => {
    expect(read(signature, cell)).toBe(cell);
  });

  test("with one odd element keeps that one as it came and reads the others", () => {
    expect(read(type("array", type("array", bigint)), '["[1]","[2","[3]"]')).toEqual([[1], "[2", [3]]);
  });

  test("is taken where it came as a list or an object already", () => {
    expect(read(type("array", type("array", bigint)), [[1], "[2]"])).toEqual([[1], [2]]);
    expect(read(type("map", varchar, type("array", bigint)), { a: "[1]" })).toEqual({ a: [1] });
  });

  test("keeps the values past a row's declared fields, and every key of a map", () => {
    expect(read(type("row", type("array", bigint)), '["[1]","[2]"]')).toEqual([[1], "[2]"]);
    const read1 = read(type("map", varchar, type("array", bigint)), '{"__proto__":"[1]","constructor":"[2]"}');
    expect(Object.entries(read1 as object)).toEqual([
      ["__proto__", [1]],
      ["constructor", [2]],
    ]);
  });

  test("is read 32 levels deep, and stays text below them", () => {
    let signature: Signature = varchar;
    let cell: unknown = "x";
    for (let level = 0; level < 40; level += 1) {
      signature = type("array", signature);
      // Lists from the ninth level up, since each level of text doubles its escapes.
      cell = level < 8 ? JSON.stringify([cell]) : [cell];
    }
    let held = read(signature, cell);
    for (let level = 0; level < 32; level += 1) held = (held as unknown[])[0];
    expect(typeof held).toBe("string");
  });
});
