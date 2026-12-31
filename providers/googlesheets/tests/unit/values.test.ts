import { describe, expect, test } from "bun:test";
import { faultOf, shownOf, typeOf, valueOf } from "../../src/values";
import { fault, formula, number, text, truth } from "../helpers/cells";
import { failure } from "../helpers/failure";

test.each([
  ["no cell", undefined, null, undefined],
  ["an empty cell", {}, null, undefined],
  ["a format without a value", { effectiveFormat: { numberFormat: { type: "DATE" } } }, null, undefined],
  ["a value without a member", { effectiveValue: {} }, null, undefined],
  ["a text", text("00042"), "00042", "text"],
  ["an empty text", text(""), "", "text"],
  ["true", truth(true), true, "boolean"],
  ["false", truth(false), false, "boolean"],
  ["a number", number(19.9), 19.9, "number"],
  ["a number that looks like a day", number(46_021), 46_021, "number"],
  ["a plain number format", number(19.9, "NUMBER", "0.00"), 19.9, "number"],
  ["a scientific one", number(1.5e30, "SCIENTIFIC"), 1.5e30, "number"],
  ["a number shown as text", number(42, "TEXT"), 42, "number"],
  ["a price", number(19.9, "CURRENCY", "$0.00"), 19.9, "currency"],
  ["a percent", number(0.25, "PERCENT"), 0.25, "percent"],
  ["a format nobody knows", number(5, "MADE_UP"), 5, "number"],
  ["a date", number(46_386, "DATE"), "2026-12-30", "date"],
  ["a date with a time in it", number(46_386.5, "DATE"), "2026-12-30T12:00:00", "date"],
  ["a date and time", number(46_386, "DATE_TIME"), "2026-12-30T00:00:00", "datetime"],
  ["a time", number(0.5, "TIME"), "12:00:00", "time"],
  ["a date outside the calendar", number(1e9, "DATE"), 1e9, "date"],
  ["a time outside it", number(1e12, "TIME", "[h]:mm"), 1e12, "time"],
  ["a time below zero", number(-0.0625, "TIME"), "-01:30:00", "time"],
  ["a day shown as its time alone", number(46_386.5, "TIME", "h:mm am/pm"), "2026-12-30T12:00:00", "datetime"],
  ["a duration of type TIME", number(1.510416666666667, "TIME", "[h]:mm:ss"), "36:15:00", "time"],
  ["a duration of type DATE_TIME", number(1.510416666666667, "DATE_TIME", "[hh]:mm:ss"), "36:15:00", "time"],
  ["a duration of type NUMBER", number(1.510416666666667, "NUMBER", "[h]:mm:ss.000"), "36:15:00", "time"],
  ["minutes that ran", number(1.5, "DATE", "[mm]:ss"), "36:00:00", "time"],
  ["seconds that ran", number(-1.5, "TIME", '"ran "[s]'), "-36:00:00", "time"],
  ["a mark in quotes", number(1.5, "DATE_TIME", 'yyyy "[h]" hh'), "1899-12-31T12:00:00", "datetime"],
  ["an escaped mark", number(1.5, "DATE_TIME", "yyyy \\[h] hh"), "1899-12-31T12:00:00", "datetime"],
  ["a colour", number(1.5, "NUMBER", "[Red]0.0"), 1.5, "number"],
  ["the sign of a currency", number(1.5, "CURRENCY", "[$h]0.0"), 1.5, "currency"],
  ["a number JSON has no form for", { effectiveValue: { numberValue: "NaN" } }, "NaN", "number"],
] as const)("%s", (_what, cell, value, type) => {
  expect(valueOf(cell)).toBe(value);
  expect(typeOf(cell)).toBe(type);
  expect(faultOf(cell)).toBeUndefined();
});

test("a pattern of signs that never end is read once, not once from each of them", () => {
  const cell = number(1.5, "NUMBER", "[$".repeat(200_000));
  const started = performance.now();
  expect(typeOf(cell)).toBe("number");
  expect(performance.now() - started).toBeLessThan(500);
});

test.each([
  ["ERROR", "#ERROR!"],
  ["NULL_VALUE", "#NULL!"],
  ["DIVIDE_BY_ZERO", "#DIV/0!"],
  ["VALUE", "#VALUE!"],
  ["REF", "#REF!"],
  ["NAME", "#NAME?"],
  ["NUM", "#NUM!"],
  ["N_A", "#N/A"],
  ["LOADING", "Loading..."],
  ["ERROR_TYPE_UNSPECIFIED", "#ERROR!"],
])("the error %s is %s", (type, word) => {
  expect(valueOf(fault(type))).toBe(word);
  expect(faultOf(fault(type))).toBe(type === "LOADING" ? "loading" : "error");
  expect(typeOf(fault(type))).toBe("error");
});

describe("what a request shows", () => {
  const cell = formula("=SUM(A1:A2)", number(3));

  test("is the value, the formula or the text Google shows", () => {
    expect(shownOf(cell, "values")).toBe(3);
    expect(shownOf(cell, "formulas")).toBe("=SUM(A1:A2)");
    expect(shownOf(cell, "text")).toBe("shown 3");
  });

  test("of a cell without a formula is its value, and of one without a text nothing", () => {
    expect(shownOf(number(46_386, "DATE"), "formulas")).toBe("2026-12-30");
    expect(shownOf({ effectiveValue: { numberValue: 1 } }, "text")).toBeNull();
    for (const show of ["values", "formulas", "text"] as const) expect(shownOf(undefined, show)).toBeNull();
  });
});

test.each([
  ["two values", { effectiveValue: { numberValue: 1, stringValue: "1" } }],
  ["a value of another type", { effectiveValue: { numberValue: "1" } }],
  ["a number past every double", { effectiveValue: { numberValue: Number.POSITIVE_INFINITY } }],
  ["a text that is none", { effectiveValue: { stringValue: 1 } }],
  ["a value nobody declared", { effectiveValue: { imageValue: "x" } }],
  ["a value that is no object", { effectiveValue: "x" }],
])("a cell with %s is not Google's", async (_what, cell) => {
  expect((await failure(() => valueOf(cell))).message).toContain("did not answer as");
});
