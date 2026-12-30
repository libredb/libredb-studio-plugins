/** The closed lists of names, held to the words of the reference one by one. */
import { expect, test } from "bun:test";
import { ESCAPED_FUNCTIONS, READING_FUNCTIONS, READING_WITH_SCHEMA, RESERVED_WORDS, TYPES } from "../../src/functions";
import functions from "../fixtures/functions.json" with { type: "json" };

const LISTS = { READING_FUNCTIONS, ESCAPED_FUNCTIONS, RESERVED_WORDS, TYPES };

test.each(Object.entries(LISTS))("%s is sorted, holds each name once, and in capital letters", (_, names) => {
  expect(names).toEqual([...new Set(names)].toSorted((a, b) => (a < b ? -1 : 1)));
  for (const name of names) expect(name).toMatch(/^[$%]?[A-Z][A-Z0-9_]*$/);
});

test("no name stands on two lists", () => {
  const all = Object.values(LISTS).flat();
  expect(new Set(all).size).toBe(all.length);
});

test("what asks another service, runs a model or calls a method of somebody's class is on none", () => {
  const all = new Set([...Object.values(LISTS).flat(), READING_WITH_SCHEMA]);
  for (const name of ["EMBEDDING", "PREDICT", "PROBABILITY", "SEARCH_INDEX", "%OBJECT", "JSON_TABLE", "OVER", "$$"]) {
    expect(all.has(name)).toBe(false);
  }
});

test("the functions are the ones of the fixture, so a new one is looked at twice", () => {
  expect({ plain: READING_FUNCTIONS, escaped: ESCAPED_FUNCTIONS }).toEqual(functions as never);
});
