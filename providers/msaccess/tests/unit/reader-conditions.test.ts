/** Every operator on every type, against a plain comparison of the same values, and what a condition may not hold. */
import { describe, expect, test } from "bun:test";
import type { Condition, Operator } from "../../src/messages";
import { testOf } from "../../src/reader/conditions";
import type { Cell } from "../../src/reader/values";
import { codeOf } from "../helpers/opened";

type Type = Parameters<typeof testOf>[0]["type"];
const ask = (type: Type, operator: Operator, value: Condition["value"]) => testOf({ type }, { operator, value });
/** The cells that meet a condition. */
const met = (type: Type, cells: readonly Cell[], operator: Operator, value: Condition["value"]) =>
  cells.filter(ask(type, operator, value));

const ORDER = {
  eq: (compared: number) => compared === 0,
  ne: (compared: number) => compared !== 0,
  lt: (compared: number) => compared < 0,
  lte: (compared: number) => compared <= 0,
  gt: (compared: number) => compared > 0,
  gte: (compared: number) => compared >= 0,
} as const;

/** For each type its cells in their order, and what a user writes for each. */
const SORTED: ReadonlyArray<readonly [Type, readonly Cell[], readonly (string | number)[]]> = [
  ["byte", [0, 5, 255], [0, 5, 255]],
  ["integer", [-32_768, 0, 7], [-32_768, 0, 7]],
  ["long", [-5, 1, 2_147_483_647], [-5, 1, 2_147_483_647]],
  ["float", [-1.5, Math.fround(0.1), 3e10], [-1.5, 0.1, 3e10]],
  ["double", [-1.5, 0.1, 0.300_000_000_000_000_04], [-1.5, 0.1, 0.300_000_000_000_000_04]],
  [
    "bigint",
    [BigInt("-9223372036854775808"), BigInt("5"), BigInt("9007199254740992"), BigInt("9007199254740993")],
    ["-9223372036854775808", 5, "9007199254740992", "9007199254740993"],
  ],
  [
    "currency",
    ["-0.0001", "0.1000", "12.3456", "922337203685477.5807"],
    ["-.0001", "0.1", "+12.34560", "922337203685477.5807"],
  ],
  [
    "numeric",
    ["-1234567890123456789012345678", "-0.5000000000", "0", "1234567890123456789012345678"],
    ["-1234567890123456789012345678", "-0.5", 0, "1234567890123456789012345678"],
  ],
  [
    "datetime",
    ["0100-01-01T12:45:00", "2026-01-31T00:00:00", "2026-01-31T00:00:00.250", "2026-01-31T10:00:00"],
    ["0100-01-01T12:45:00", "2026-01-31", "2026-01-31T00:00:00.25", "2026-01-31T10:00:00"],
  ],
  [
    "datetimextended",
    ["1899-12-29T06:00:00.0000001", "2026-01-31T10:00:00.0000000", "2026-01-31T10:00:00.0000001"],
    ["1899-12-29T06:00:00.000000100", "2026-01-31T10:00:00", "2026-01-31T10:00:00.0000001"],
  ],
];

describe.each(SORTED)("a condition on %s", (type, cells, written) => {
  test.each(Object.keys(ORDER) as (keyof typeof ORDER)[])(
    "with %s keeps the cells it should, none that is empty",
    (operator) => {
      for (const [at, value] of written.entries()) {
        const expected = cells.filter((_, other) => ORDER[operator](other - at));
        expect(met(type, [...cells, null], operator, value)).toEqual(expected);
      }
    },
  );
});

test("null meets the empty cells, and ne null all others", () => {
  for (const [type, cell] of [
    ["binary", Buffer.alloc(2)],
    ["ole", Buffer.alloc(0)],
    ["text", ""],
    ["long", 0],
    ["repid", "x"],
  ] as const) {
    expect(met(type, [cell, null], "eq", null)).toEqual([null]);
    expect(met(type, [cell, null], "ne", null)).toEqual([cell]);
  }
});

test("a text is compared letter by letter, and contains takes it as it stands", () => {
  const cells = ["Ankara", "ankara", "An%", "", null];
  for (const type of ["text", "memo"] as const) {
    expect(met(type, cells, "eq", "ankara")).toEqual(["ankara"]);
    expect(met(type, cells, "ne", "ankara")).toEqual(["Ankara", "An%", ""]);
    expect(met(type, cells, "contains", "kar")).toEqual(["Ankara", "ankara"]);
    expect(met(type, cells, "contains", "%")).toEqual(["An%"]);
  }
});

test("a Yes/No is true or false", () => {
  expect(met("boolean", [true, false], "eq", false)).toEqual([false]);
  expect(met("boolean", [true, false], "ne", false)).toEqual([true]);
});

test("a Replication ID is found in any case, with braces or without", () => {
  const cell = "12345678-90ab-cdef-1234-567890abcdef";
  for (const written of [cell, cell.toUpperCase(), `{${cell}}`])
    expect(met("repid", [cell], "eq", written)).toEqual([cell]);
  expect(met("repid", [cell], "ne", cell.replace("1", "2"))).toEqual([cell]);
});

test("what does not fit the type of a column is refused with what it takes", () => {
  const refused: ReadonlyArray<readonly [Type, Operator, Condition["value"], string]> = [
    ["long", "eq", "5", "number"],
    ["float", "lt", true, "number"],
    ["currency", "eq", 0.1, "exact"],
    ["numeric", "eq", "1,5", "exact"],
    ["numeric", "eq", "", "exact"],
    ["numeric", "eq", ".", "exact"],
    ["numeric", "eq", "1e5", "exact"],
    ["bigint", "eq", "1".repeat(65), "exact"],
    ["bigint", "eq", false, "exact"],
    ["boolean", "eq", 1, "boolean"],
    ["boolean", "gt", true, "order"],
    ["datetime", "eq", "31.01.2026", "date"],
    ["datetime", "eq", "2026-02-30", "date"],
    ["datetime", "eq", "2026-01-31T24:00:00", "date"],
    ["datetime", "eq", "2026-01-31T10:00:00Z", "date"],
    ["datetimextended", "gte", 5, "date"],
    ["repid", "eq", "12345678", "guid"],
    ["repid", "eq", 5, "guid"],
    ["repid", "lt", "12345678-90ab-cdef-1234-567890abcdef", "order"],
    ["text", "eq", 5, "text"],
    ["memo", "gt", "a", "order"],
    ["long", "contains", "5", "contains"],
    ["text", "contains", 5, "contains"],
    ["ole", "eq", "x", "binary"],
    ["binary", "lt", "x", "order"],
  ];
  for (const [type, operator, value, takes] of refused) {
    expect(codeOf(() => ask(type, operator, value))).toEqual({ code: "wrong-value", takes });
  }
});
