/**
 * The first word of a PartiQL statement, which says whether it writes: every text a real server was asked, with what
 * it did (DynamoDB Local 3.3.2), and the comments two servers could end at different places.
 */
import { describe, expect, test } from "bun:test";
import { readVerb } from "../../src/partiql";

const DELETE = "DELETE FROM types WHERE id = 'x'";

test.each([
  [DELETE, "DELETE"],
  [`(${DELETE})`, "DELETE"],
  [`((\n\t ${DELETE}))`, "DELETE"],
  ["delete from t", "DELETE"],
  ["Update t set a = 1", "UPDATE"],
  ["INSERT INTO t VALUE {'a': 1}", "INSERT"],
  ["SELECT * FROM t", "SELECT"],
  [`-- a\n${DELETE}`, "DELETE"],
  [`-- a\r\n${DELETE}`, "DELETE"],
  [`--\ttab\n--\n${DELETE}`, "DELETE"],
  [`/* a */ ${DELETE}`, "DELETE"],
  [`/**/${DELETE}`, "DELETE"],
  [`/* -- */ ${DELETE}`, "DELETE"],
  [`-- /*\n${DELETE}`, "DELETE"],
  ["SELECT(1)", "SELECT"],
] as const)("%j is a %s", (text, verb) => {
  expect(readVerb(text)).toEqual({ verb });
});

describe("a comment two servers could end at different places", () => {
  test.each([
    ["a nested comment that hides a write", `/* /* */ SELECT */ ${DELETE}`],
    // The server wrote on this one, which a reader that nests comments never ends.
    ["a comment that opens another", `/* a /* b */ ${DELETE}`],
    ["a nested comment before a SELECT", "/* a /* b */ c */ SELECT id FROM types WHERE id='x'"],
    ["a comment whose end holds an opening", `/* a /*/ ${DELETE}`],
    // The server wrote on this one: a reader that ends the line at a line feed alone would still be in the comment.
    ["a carriage return alone", `-- a\r${DELETE}`],
    ["a carriage return before a line end of two characters", `-- a\r\r\n${DELETE}`],
    ["a line separator", `-- a\u2028${DELETE}`],
    ["a paragraph separator", `-- a\u2029${DELETE}`],
    ["a next line", `-- a\u0085${DELETE}`],
    ["a vertical tab", `-- a\v${DELETE}`],
    ["a form feed", `-- a\f${DELETE}`],
    ["a NUL", `-- a\0\n${DELETE}`],
    ["the same before a SELECT", "-- a\u2028SELECT 1"],
  ])("%s is refused", (_what, text) => {
    expect(readVerb(text)).toEqual({
      refusal:
        "The comment before the statement holds /*, a line end or a control character that servers read differently. Take it out, or move it behind the first word. Nothing was sent.",
    });
  });
});

test.each([
  "",
  "   ",
  "/* never ended",
  "-- only a comment",
  `\u00a0${DELETE}`,
  `\ufeff${DELETE}`,
  `\u200b${DELETE}`,
  `\v${DELETE}`,
  `;${DELETE}`,
  `# a\n${DELETE}`,
  `// a\n${DELETE}`,
  // The server wrote on these two, so a verb it takes and this list lacks is a refusal and never a read.
  "FROM types WHERE id = 'x' REMOVE v",
  "FROM types WHERE id = 'x' SET v = '9'",
  "REMOVE types.v WHERE id = 'x'",
  "UPSERT INTO types VALUE {'id':'x','v':'9'}",
  "REPLACE INTO types VALUE {'id':'x','v':'9'}",
  "EXEC foo",
  "PIVOT 1 AT 'a' FROM types",
  "SELECTED",
  "SELECT_1",
  "constructor",
  "\u017fELECT 1",
])("%j starts with no verb of the list", (text) => {
  expect(readVerb(text)).toEqual({
    refusal: "A PartiQL statement starts with SELECT, INSERT, UPDATE or DELETE. Nothing was sent.",
  });
});
