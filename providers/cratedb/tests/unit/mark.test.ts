/** The mark in front of each run: new for every run, off again in what is shown, and the whole of what a stop asks for. */
import { expect, test } from "bun:test";
import { lookupOf, newMark, withoutMark } from "../../src/mark";
import { LOOKUP, markOf } from "../helpers/fake-server";

test("is one short comment in one line, and another one each time", () => {
  const marks = Array.from({ length: 100 }, newMark);
  for (const mark of marks) expect(mark).toMatch(/^\/\* libredb-[0-9a-f]{16} \*\/ $/);
  expect(new Set(marks).size).toBe(100);
});

test("is taken off a text that begins with one, once", () => {
  const [mark, other] = [newMark(), newMark()];
  expect(withoutMark(`${mark}select 1`)).toBe("select 1");
  expect(withoutMark(`${mark}${other}select 1`)).toBe(`${other}select 1`);
  expect(markOf(`${mark}select 1`)).toBe(mark);
  for (const text of [`select ${mark}`, "/* libredb-1 */ select 1", " select 1", ""])
    expect(withoutMark(text)).toBe(text);
});

test("is looked for at the start of a statement, as an argument", () => {
  // A percent sign or an underscore would stand for other letters in LIKE, and a mark has none.
  expect(lookupOf("/* libredb-0123456789abcdef */ ")).toEqual([LOOKUP, ["/* libredb-0123456789abcdef */%"]]);
});
