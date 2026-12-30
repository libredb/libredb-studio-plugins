/** The names a bracket may follow, held to the lists of the source of each tested version. */
import { expect, test } from "bun:test";
import { FUNCTIONS } from "../../src/functions";
import source from "../fixtures/source-words.json" with { type: "json" };

/** Known to the server and refused on a read-only connection. */
const LEFT_OUT = ["hybrid_match"];
const WORDS = "and between by div facet from in interval mod not on option or select values where".split(" ");

test.each(Object.entries(source))("%s: every function of the source is known, and nothing else is", (_, lists) => {
  const own = [...lists.functions.split(" "), ...lists.others.split(" ")];
  expect(own.length).toBeGreaterThan(110);
  expect(own.filter((name) => !FUNCTIONS.has(name))).toEqual(LEFT_OUT);
  const known = new Set([...own, ...WORDS]);
  expect([...FUNCTIONS].filter((name) => !known.has(name))).toEqual([]);
});
