/** Where a read goes on: at the millisecond of the last message, behind those that were read there. */
import { describe, expect, test } from "bun:test";
import { advanced, behindEdge, type Cursor, edgeOf, type MessageRow } from "../../src/cursor";

const row = (ms: number, key: string): MessageRow => ({ ms, key, fields: new Map() });
const START: Cursor = { start: 10, end: 20, seen: [] };

describe("the newest first", () => {
  test("goes on at the last millisecond, with the keys read there in their order", () => {
    const next = advanced(START, [row(19, "a"), row(15, "b"), row(15, "c")], "backward");
    expect(next).toEqual({ start: 10, end: 16, seen: ["b", "c"] });
    expect(edgeOf(next, "backward")).toBe(15);
    expect(advanced(next, [row(15, "d")], "backward")).toEqual({ start: 10, end: 16, seen: ["b", "c", "d"] });
    expect(advanced(next, [row(12, "e")], "backward")).toEqual({ start: 10, end: 13, seen: ["e"] });
  });

  test("goes on behind a millisecond that is too full", () => {
    expect(behindEdge({ start: 10, end: 16, seen: ["b"] }, "backward")).toEqual({ start: 10, end: 15, seen: [] });
  });
});

describe("the oldest first", () => {
  test("goes on at the last millisecond, with the keys read there in their order", () => {
    const next = advanced(START, [row(10, "a"), row(15, "b")], "forward");
    expect(next).toEqual({ start: 15, end: 20, seen: ["b"] });
    expect(edgeOf(next, "forward")).toBe(15);
    expect(advanced(next, [row(15, "c")], "forward").seen).toEqual(["b", "c"]);
  });

  test("goes on behind a millisecond that is too full", () => {
    expect(behindEdge({ start: 15, end: 20, seen: ["b"] }, "forward")).toEqual({ start: 16, end: 20, seen: [] });
  });
});

test("no row leaves the place as it is", () => {
  expect(advanced(START, [], "backward")).toBe(START);
});
