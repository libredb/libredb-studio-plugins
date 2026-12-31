/** Where a read goes on: at the nanosecond it stopped at, without the lines that were read there. */
import { expect, test } from "bun:test";
import { advanced, behindEdge, type Cursor, type LineRow, unseen } from "../../src/cursor";

const row = (ns: number, line: string, more: Partial<LineRow> = {}): LineRow => ({
  ns: BigInt(ns),
  line,
  stream: [["app", "a"]],
  metadata: [],
  parsed: [],
  ...more,
});
const START: Cursor = { start: 0n, end: 100n, seen: new Map() };
const count = ({ seen }: Cursor) => [...seen.values()].reduce((sum, each) => sum + each, 0);

test("it goes on at the last line's nanosecond, that nanosecond included", () => {
  const backward = advanced(START, [row(9, "a"), row(7, "b"), row(7, "c")], "backward");
  expect([backward.start, backward.end, count(backward)]).toEqual([0n, 8n, 2]);
  const forward = advanced(START, [row(7, "a"), row(9, "b")], "forward");
  expect([forward.start, forward.end, count(forward)]).toEqual([9n, 100n, 1]);
  expect(advanced(START, [], "forward")).toEqual(START);
});

test("what was read at one nanosecond adds up over parts, and is let go behind it", () => {
  const first = advanced(START, [row(7, "a"), row(7, "a")], "forward");
  const second = advanced(first, [row(7, "b"), row(7, "a")], "forward");
  expect([...second.seen.values()].sort()).toEqual([1, 3]);
  expect(count(first)).toBe(2);
  expect(count(advanced(second, [row(8, "a")], "forward"))).toBe(1);
});

test("a line is taken out as often as it was read, by its text and by every label", () => {
  const read = [row(7, "a"), row(7, "a"), row(7, "a", { metadata: [["k", "1"]] })];
  const cursor = advanced(START, read, "backward");
  expect(unseen(read, cursor, "backward")).toEqual([]);
  const others = [
    row(7, "b"),
    row(7, "a", { metadata: [["k", "2"]] }),
    row(7, "a", { parsed: [["k", "1"]] }),
    row(7, "a", { stream: [["app", "b"]] }),
    row(6, "a"),
  ];
  expect(unseen([...read, row(7, "a"), ...others], cursor, "backward")).toEqual([row(7, "a"), ...others]);
  // The cursor is not used up by that.
  expect(unseen(read, cursor, "backward")).toEqual([]);
});

test("a full nanosecond is left behind", () => {
  const backward = advanced(START, [row(7, "a")], "backward");
  expect(behindEdge(backward, "backward")).toEqual({ start: 0n, end: 7n, seen: new Map() });
  const forward = advanced(START, [row(7, "a")], "forward");
  expect(behindEdge(forward, "forward")).toEqual({ start: 8n, end: 100n, seen: new Map() });
});
