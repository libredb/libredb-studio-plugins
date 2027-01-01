/** Where a read goes on: at the nanosecond it stopped at, without the lines that were read there. */
import { expect, test } from "bun:test";
import { advanced, behindEdge, type Cursor, type LineRow, unseen } from "../../src/cursor";

const row = (ns: number, line: string, more: readonly (readonly [string, string])[] = [["app", "a"]]): LineRow => ({
  ns: BigInt(ns),
  fields: new Map([["_msg", line], ...more]),
});
const START: Cursor = { start: BigInt(0), end: BigInt(100), seen: new Map() };
const count = ({ seen }: Cursor) => [...seen.values()].reduce((sum, each) => sum + each, 0);

test("it goes on at the last line's nanosecond, that nanosecond included", () => {
  const backward = advanced(START, [row(9, "a"), row(7, "b"), row(7, "c")], "backward");
  expect([backward.start, backward.end, count(backward)]).toEqual([BigInt(0), BigInt(8), 2]);
  const forward = advanced(START, [row(7, "a"), row(9, "b")], "forward");
  expect([forward.start, forward.end, count(forward)]).toEqual([BigInt(9), BigInt(100), 1]);
  expect(advanced(START, [], "forward")).toEqual(START);
});

test("what was read at one nanosecond adds up over parts, and is let go behind it", () => {
  const first = advanced(START, [row(7, "a"), row(7, "a")], "forward");
  const second = advanced(first, [row(7, "b"), row(7, "a")], "forward");
  expect([...second.seen.values()].sort()).toEqual([1, 3]);
  expect(count(first)).toBe(2);
  expect(count(advanced(second, [row(8, "a")], "forward"))).toBe(1);
});

test("a line is taken out as often as it was read, by every field, whatever their order", () => {
  const read = [row(7, "a"), row(7, "a"), row(7, "a", [["k", "1"]])];
  const cursor = advanced(START, read, "backward");
  expect(unseen(read, cursor, "backward")).toEqual([]);
  const others = [row(7, "b"), row(7, "a", [["k", "2"]]), row(7, "a", [["app", "b"]]), row(6, "a")];
  expect(unseen([...read, row(7, "a"), ...others], cursor, "backward")).toEqual([row(7, "a"), ...others]);
  const turned = { ns: BigInt(7), fields: new Map([...row(7, "a").fields].reverse()) };
  expect(unseen([turned], cursor, "backward")).toEqual([]);
  // The cursor is not used up by that.
  expect(unseen(read, cursor, "backward")).toEqual([]);
});

test("a full nanosecond is left behind", () => {
  const backward = advanced(START, [row(7, "a")], "backward");
  expect(behindEdge(backward, "backward")).toEqual({ start: BigInt(0), end: BigInt(7), seen: new Map() });
  const forward = advanced(START, [row(7, "a")], "forward");
  expect(behindEdge(forward, "forward")).toEqual({ start: BigInt(8), end: BigInt(100), seen: new Map() });
});
