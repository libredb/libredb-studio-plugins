/** The `;` that ends a statement is left out, and every other text goes as it was written. */
import { expect, test } from "bun:test";
import { withoutTerminator } from "../../src/reading";
import { otherReading, randomTexts } from "../helpers/other-reader";

test.each([
  ["SELECT 1;", "SELECT 1"],
  ["SELECT 1 ; \n", "SELECT 1"],
  ["SELECT 1; -- end", "SELECT 1 -- end"],
  ["SELECT 1; /* end */", "SELECT 1 /* end */"],
  ["SELECT ';';", "SELECT ';'"],
  ["SELECT a[1];", "SELECT a[1]"],
  ["SELECT 'a\\\\d';", "SELECT 'a\\\\d'"],
  ["SELECT * FROM t WHERE a LIKE 'a\\_b' ESCAPE '\\';", "SELECT * FROM t WHERE a LIKE 'a\\_b' ESCAPE '\\'"],
])("%j is sent as %j", (written, sent) => {
  expect(withoutTerminator(written)).toBe(sent);
});

test.each([
  "SELECT 1",
  " SELECT 1 ",
  "SELECT 1 -- a;",
  "SELECT ';'",
  "SELECT 1; SELECT 2",
  "SELECT 1; 'x'",
  "SELECT 'a;",
  "ALTER TABLE t SET TBLPROPERTIES ('note'='it\\'s old; -- see x')",
  "ALTER TABLE t SET TBLPROPERTIES ('note'='x\\'; --')",
])("%j is sent as it is", (written) => {
  expect(withoutTerminator(written)).toBe(written);
});

test("no `;` is taken out of a text that a reader who escapes with a backslash sees whole", () => {
  let taken = 0;
  for (const text of randomTexts(["SELECT", "ALTER TABLE t SET"], 30_000, 7)) {
    const sent = withoutTerminator(text);
    if (sent === text) continue;
    taken += 1;
    const { ends, open } = otherReading(text);
    const isEnd = (end: number) => `${text.slice(0, end)}${text.slice(end + 1)}`.trimEnd() === sent;
    if (!open && !ends.some(isEnd)) throw new Error(`${JSON.stringify(text)} is sent as ${JSON.stringify(sent)}`);
  }
  expect(taken).toBeGreaterThan(1_000);
});
