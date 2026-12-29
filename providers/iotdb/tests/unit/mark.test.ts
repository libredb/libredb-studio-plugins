/** The mark that tells one run from every other on the server's list. */
import { expect, test } from "bun:test";
import { marked, newMark, withoutMark, withoutMarks } from "../../src/mark";
import { readStatement } from "../../src/statement";

test("is forty characters of white space, and never the same twice", () => {
  const marks = Array.from({ length: 1_000 }, newMark);
  for (const mark of marks) expect(mark).toMatch(/^[ \t]{40}$/);
  expect(new Set(marks).size).toBe(1_000);
});

test("stands in the place of the statement's own trailing space, and is no part of what is shown", () => {
  const mark = newMark();
  expect(marked("select 1 \n", mark)).toBe(`select 1${mark}`);
  expect(withoutMark(marked("select 1", mark))).toBe("select 1");
});

test("leaves a sign that ends a name of the tree model where it is", () => {
  const mark = newMark();
  for (const sign of ["\u3000", "\u00a0", "\ufeff"]) {
    expect(marked(`delete timeseries root.a.b${sign} \n`, mark)).toBe(`delete timeseries root.a.b${sign}${mark}`);
  }
});

test("is left out where the server repeats the statement in a sentence", () => {
  expect(withoutMarks(`Exception occurred: "${marked("select 1", newMark())}". It failed.`)).toBe(
    'Exception occurred: "select 1". It failed.',
  );
});

test("behind a comment at the end stays outside it in the tree model and inside it in the table model", () => {
  const mark = newMark();
  const sentOf = (dialect: "tree" | "table") => (readStatement("select 1 -- x", dialect) as { sent: string }).sent;
  expect(marked(sentOf("tree"), mark)).toBe(`select 1${mark}`);
  expect(marked(sentOf("table"), mark)).toBe(`select 1 -- x${mark}`);
});
