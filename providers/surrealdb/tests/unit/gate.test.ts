/** The check of a read-only connection: every read passes, and every other text is refused by what stopped it. */
import { describe, expect, test } from "bun:test";
import { refusalOf, refuseWrite } from "../../src/gate";
import { lex } from "../../src/lex";
import { EFFECT_WORDS } from "../../src/words";
import { READS, READS_WITH_WORDS, REFUSED } from "../helpers/statements";

const refusal = (text: string) => refusalOf(text, lex(text));

test.each(READS)("reads: %s", (text) => {
  expect(refusal(text)).toBeUndefined();
});

test.each(Object.entries(READS_WITH_WORDS))("reads: %s", (_, text) => {
  expect(refusal(text)).toBeUndefined();
});

test.each(Object.entries(REFUSED))("is refused: %s", (_, text) => {
  expect(refusal(text)).toBeDefined();
});

describe("a statement's word", () => {
  test.each([...EFFECT_WORDS])(
    "%s is refused in either case, and is a name in backticks, as a key and behind a dot",
    (word) => {
      for (const each of [word, word.toLowerCase()]) {
        expect(refusal(`${each} a`)).toBe(`${word} is not a read.`);
        expect(refusal(`RETURN (${each} a)`)).toBe(`${word} is not a read.`);
        expect(refusal(`SELECT \`${each}\` FROM a`)).toBeUndefined();
        expect(refusal(`RETURN { ${each}: 1 }`)).toBeUndefined();
        expect(refusal(`SELECT a.${each} FROM b`)).toBeUndefined();
      }
    },
  );
});

test.each([
  ["fn::a::b(1)", "fn::a::b is a function somebody defined, and this package cannot see what it does."],
  ["ML::m(1)", "ml::m is a function somebody defined, and this package cannot see what it does."],
  ["http::get('x')", "http::get is not one of the functions this package knows as a read."],
  ["later::added(1)", "later::added is not one of the functions this package knows as a read."],
  ["a.put(1)", "put is not one of the functions this package knows as a read."],
  ["$f(1)", "This text calls something by a name or value the package cannot read."],
  ["`count`(1)", "This text calls something by a name or value the package cannot read."],
  ["math::pi::`x`", "This text calls something by a name or value the package cannot read."],
  ["newer(1)", "newer is not one of the functions this package knows as a read."],
  ["ml::1a<1.0.0>(1)", "This text calls something by a name or value the package cannot read."],
  ["VACUUM a", "VACUUM is not a word this package knows as part of a read."],
  ["RETURN 1; VACUUM;", "VACUUM is not a word this package knows as part of a read."],
  ["'a", "The package cannot tell where a text ends."],
  ["RETURN r'a:[DELETE b]'", "DELETE is not a read."],
  [
    "SELECT * FROM a FETCH $b",
    "$b stands in a FETCH or an OMIT, and its value is not in the text: write the names of the fields there.",
  ],
])("%s says why", (text, sentence) => {
  expect(refusal(text)).toBe(sentence);
});

test("the failure says that nothing was run and how to run it", () => {
  expect(() => refuseWrite("SELECT 1")).not.toThrow();
  expect(() => refuseWrite("DELETE a")).toThrow(
    "DELETE is not a read. This connection is read-only: turn off Read-only in its settings to run it. Nothing was run.",
  );
});
