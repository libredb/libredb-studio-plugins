/** The mark of a run: that it is new each time, is found by its lookup alone and comes off again. */
import { expect, test } from "bun:test";
import { lookupOf, newMark, withoutMark } from "../../src/mark";

test("a mark is a comment of its own for each run, and comes off a statement", () => {
  const [first, second] = [newMark(), newMark()];
  expect(first).toMatch(/^\/\* libredb-[0-9a-f]{16} \*\/ $/);
  expect(first).not.toBe(second);
  expect(withoutMark(`${first}select 1`)).toBe("select 1");
  expect(withoutMark("/* libredb */ select 1")).toBe("/* libredb */ select 1");
});

test("a lookup asks for the statements that start with the mark", () => {
  expect(lookupOf("/* libredb-0123456789abcdef */ ")).toBe(
    "SELECT query_id FROM query_activity() WHERE query LIKE '/* libredb-0123456789abcdef */%'",
  );
});
