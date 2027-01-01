/** The places a session's results can go on from. */
import { expect, test } from "bun:test";
import type { Cursor } from "../../src/cursor";
import { createPositions, type Position } from "../../src/positions";
import type { ReadRange } from "../../src/ranges";

const seen = (count: number) => new Map(Array.from({ length: count }, (_, at) => [String(at), 1]));
const cursor = (keys = 1): Cursor => ({ start: BigInt(0), end: BigInt(9), seen: seen(keys) });
const readOf = (start: number, end: number): ReadRange => {
  const range = { start: BigInt(start), end: BigInt(end) };
  return { window: range, told: range, assumed: false, now: BigInt(end) };
};
const RANGE = readOf(0, 9);
const LATER = readOf(1, 10);
const position = (statement: string, rows: readonly number[], keys = 1): Position => ({
  statement,
  part: 100,
  range: RANGE,
  replaced: false,
  marks: rows.map((row) => ({ row, cursor: cursor(keys), ended: false })),
});

test("a page is found by its statement and by a row it can begin with", () => {
  const positions = createPositions();
  positions.keep(position("a", [500, 501]));
  expect(positions.find("a", 500)).toMatchObject({ part: 100, mark: { row: 500 } });
  expect(positions.find("a", 501).mark.row).toBe(501);
  for (const offset of [0, 499, 502]) expect(() => positions.find("a", offset)).toThrow("can no longer be continued");
  expect(() => positions.find("b", 500)).toThrow("Run the statement again");
  positions.keep(position("a", [1_000]));
  expect(() => positions.find("a", 500)).toThrow();
  expect(positions.drop("a", RANGE)).toBeFalse();
  expect(() => positions.find("a", 1_000)).toThrow();
});

test("four are held, the newest of them", () => {
  const positions = createPositions();
  for (const statement of ["a", "b", "c", "d", "e"]) positions.keep(position(statement, [1]));
  expect(() => positions.find("a", 1)).toThrow();
  for (const statement of ["b", "c", "d", "e"]) expect(positions.find(statement, 1).mark.row).toBe(1);
});

test("8 MiB are held together, a line at an edge counted as 100 bytes, and the newest whatever its size", () => {
  const positions = createPositions();
  positions.keep(position("a", [1], 50_000));
  positions.keep(position("b", [1], 30_000));
  expect(positions.find("a", 1)).toBeDefined();
  positions.keep(position("c", [1], 10_000));
  expect(() => positions.find("a", 1)).toThrow();
  expect(positions.find("b", 1)).toBeDefined();
  positions.keep(position("d", [1], 90_000));
  expect(positions.find("d", 1)).toBeDefined();
  expect(() => positions.find("c", 1)).toThrow();
});

test("a run that takes the place of one over another range is known as such, whichever is held first", () => {
  const positions = createPositions();
  expect(positions.drop("a", RANGE)).toBeFalse();
  positions.keep(position("a", [1]));
  expect(positions.find("a", 1)).toMatchObject({ range: RANGE, replaced: false });
  positions.keep({ ...position("a", [1]), range: LATER });
  expect(positions.find("a", 1)).toMatchObject({ range: LATER, replaced: true });
  expect(positions.drop("a", RANGE)).toBeTrue();
  expect(positions.drop("a", RANGE)).toBeFalse();
});

test("a run at another time over the same range is no other", () => {
  const positions = createPositions();
  positions.keep(position("a", [1]));
  expect(positions.drop("a", { ...RANGE, now: BigInt(99) })).toBeFalse();
});
