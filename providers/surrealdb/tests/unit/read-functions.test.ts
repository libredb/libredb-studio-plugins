/**
 * The lists of functions and methods against the ones each version of the server has: each name is known as a read or
 * as one with an effect, and as one of the two alone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFINED_PATHS,
  EFFECT_FUNCTIONS,
  EFFECT_METHODS,
  READ_FUNCTIONS,
  READ_METHODS,
} from "../../src/read-functions";

const lines = (name: string) =>
  readFileSync(join(import.meta.dir, "..", "fixtures", name), "utf8")
    .trimEnd()
    .split("\n");
/** Each function with the versions that have it. */
const FUNCTIONS = lines("functions.txt").map((line) => line.split(" ") as [string, ...string[]]);

describe.each(["3.3.5", "4.0.2", "4.1.5"])("the functions of %s", (version) => {
  const its = FUNCTIONS.filter(([, ...versions]) => versions.includes(version)).map(([name]) => name);

  test("are each on one of the two lists", () => {
    expect(its.length).toBeGreaterThan(400);
    expect(its.filter((name) => READ_FUNCTIONS.has(name) === EFFECT_FUNCTIONS.has(name))).toEqual([]);
  });
});

test("the lists hold no function that no version has", () => {
  const known = new Set(FUNCTIONS.map(([name]) => name));
  expect([...READ_FUNCTIONS, ...EFFECT_FUNCTIONS].filter((name) => !known.has(name))).toEqual([]);
});

test("the methods of 4.0.2 are each on one of the two lists", () => {
  const unknown = lines("methods-4.0.2.txt").filter((name) => READ_METHODS.has(name) === EFFECT_METHODS.has(name));
  expect(unknown).toEqual([]);
});

test("a name is written in lower case, and no function begins like what somebody defined", () => {
  for (const name of [...READ_FUNCTIONS, ...EFFECT_FUNCTIONS, ...READ_METHODS, ...EFFECT_METHODS]) {
    expect(name).toMatch(/^[a-z][a-z0-9_]*(?:::[a-z][a-z0-9_]*)*$/);
    expect(DEFINED_PATHS.has(name.split("::", 1)[0] as string)).toBe(false);
  }
});
