/**
 * The store of a JSON column's texts (`DocumentColumn` in src/session.ts), read directly: the provider walks it one
 * entry a cell and only as far as a page asks, so only this test sees where the walk ends.
 */
import { expect, test } from "bun:test";
import { PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { DocumentColumn } from "../../src/session";

test("the walk answers one entry a cell held, in the order read, and ends at the last, whatever its block holds past it", () => {
  const column = new DocumentColumn({ bytes: 0 });
  const cells = ['{"n": 9007199254740993}', '{"n": 1}', "[0.33333333333333333333]", '{"s": "şeker"}'].map(column.read);

  expect(cells).toEqual([{ n: "9007199254740993" }, { n: 1 }, [1 / 3], { s: "şeker" }]);
  expect(column.holdsText).toBe(true);
  expect([...column.texts()]).toEqual(['{"n": 9007199254740993}', undefined, "[0.33333333333333333333]", undefined]);
});

test("a cell read once the texts passed a page gets no entry, so the walk ends before it", () => {
  const carried = { bytes: 0 };
  const column = new DocumentColumn(carried);
  column.read('{"n": 9007199254740993}');
  carried.bytes = PAGE_MAX_BYTES + 1;

  expect(column.read('{"n": 9007199254740995}')).toEqual({ n: "9007199254740995" });
  expect([...column.texts()]).toEqual(['{"n": 9007199254740993}']);
});

test("a column that starts over holds the texts of the cells read from there on, and has their room", () => {
  const carried = { bytes: 0 };
  const column = new DocumentColumn(carried);
  // More than one block of them, so that a full one is let go too.
  const long = `["${"x".repeat(100_000)}", 9007199254740993]`;
  for (let at = 0; at < 3; at += 1) column.read(long);
  carried.bytes = PAGE_MAX_BYTES + 1;

  column.startOver();
  expect(carried.bytes).toBe(0);
  expect(column.holdsText).toBe(false);
  column.read('{"n": 9007199254740993}');
  expect([...column.texts()]).toEqual(['{"n": 9007199254740993}']);
});
