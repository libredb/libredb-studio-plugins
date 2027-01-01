/** What of a filter is sent, held against the examples both products publish for their selectors. */
import { describe, expect, test } from "bun:test";
import { refusalOfFilter } from "../../src/filter";

const NO_XML = "XPATH and XQUERY make the broker read every body as XML, and are not offered.";
const NO_COMMENT = "A filter takes no comment here.";
const OPEN = "A quote in the filter is not closed.";

test.each([
  "JMSType = 'car' AND color = 'blue' AND weight > 2500",
  "phone LIKE '12%3'",
  "word LIKE 'l_se'",
  "underscored LIKE '\\_%' ESCAPE '\\'",
  "age NOT BETWEEN 15 AND 19",
  "Country IN ('UK', 'US', 'France')",
  "prop_name IS NOT NULL",
  "convert_string_expressions:age = '3'",
  "hyphenated_props:foo-bar = 1",
  "AMQPriority = 9",
  "name = 'XPATH'",
  "name = 'it''s XPATH'",
  "name = 'a -- b /* c */'",
  '"XQUERY" = 1',
  '"a""b" = 1',
  "xpaths = 1",
  "my_xpath = 1",
  "$xquery1 = 2",
  "n = 1 - 2 AND m = 4 / 2 * 3",
  "limits > 5",
  "limit = 5",
])("%s is sent", (filter) => {
  expect(refusalOfFilter(filter)).toBeUndefined();
});

describe("the two words for XML", () => {
  test.each([
    "xpath '//a'",
    "XPATH '//a'",
    "XPath\n'//a'",
    "a = 1 OR XQUERY '1'",
    "(xpath '1')",
    "'x' = 'x' AND xPaTh '1'",
    "'a'XPATH'1'",
    '"a"XPATH"1"',
    "a=1OR XPATH '1'",
    "1xpath '1'",
    "1.xpath '1'",
    ".5xpath '1'",
    "1.e5xquery '1'",
    "0x1fxpath '1'",
    "1Lxpath '1'",
    "1xpathology '1'",
    "a.xpath_of = 1",
  ])("are refused in %s", (filter) => {
    expect(refusalOfFilter(filter)).toBe(NO_XML);
  });
});

test.each([
  ["", "where takes a filter, such as where region = 'eu'."],
  ["[null]", "where takes a filter, such as where region = 'eu'."],
  ['""', "where takes a filter, such as where region = 'eu'."],
  ["x".repeat(8_193), "A filter takes at most 8,192 characters."],
  ["a = '\0'", "A filter takes no control character but tab and line breaks, and no half of a character."],
  ["a = '\v'", "A filter takes no control character but tab and line breaks, and no half of a character."],
  ["a = 1\f", "A filter takes no control character but tab and line breaks, and no half of a character."],
  ["a = '\ud83d'", "A filter takes no control character but tab and line breaks, and no half of a character."],
  ["a = 'x", OPEN],
  ["a = 'it''s", OPEN],
  ['"a = 1', OPEN],
  ["a = '\"' AND \"b", OPEN],
  ["a = 1 -- x", NO_COMMENT],
  ["a = 1 --'", NO_COMMENT],
  ["a /* ' */ = 1", NO_COMMENT],
  ["a = 1 --5", NO_COMMENT],
  ["a = 1 limit 5", "limit stands before where."],
  ["a = 1 LIMIT 50 ", "limit stands before where."],
])("%j is refused", (filter, refusal) => {
  expect(refusalOfFilter(filter)).toBe(refusal);
});

test("a filter of the longest size is read in no time", () => {
  const started = performance.now();
  for (const sign of ["a", " ", "(", "x.", "1", "''", "xpat", "limit "]) {
    refusalOfFilter(sign.repeat(Math.floor(8_192 / sign.length)));
  }
  expect(performance.now() - started).toBeLessThan(1_000);
});
