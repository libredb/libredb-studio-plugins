/** The pages a session holds so that a result goes on where it stopped: which one is found, and what is let go. */
import { expect, test } from "bun:test";
import type { Reader } from "../../src/pages";
import { createPositions, type Position } from "../../src/positions";

const reader = (weight: number): Reader => ({
  next: () => Promise.reject(new Error("no page is read here")),
  ended: false,
  whole: true,
  found: 0,
  inParts: true,
  atEnd: () => [],
  weight,
  onward: () => reader(weight),
});
const at = (statement: string, from: number, count: number, weight = 10): Position => ({
  statement,
  from,
  rows: Array.from({ length: count }, (_, row) => ({ row: from + row })),
  reader: reader(0),
  most: 500,
  weight,
});

test("a page is found by its text and a row it holds, or its end", () => {
  const positions = createPositions();
  const page = at("a", 500, 10);
  positions.keep(page);
  for (const offset of [500, 505, 510]) expect(positions.find("a", offset)).toBe(page);
  for (const [statement, offset] of [
    ["a", 499],
    ["a", 511],
    ["b", 505],
  ] as const) {
    expect(() => positions.find(statement, offset)).toThrow(
      "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.",
    );
  }
});

test("a result holds one page: the one it goes on to replaces its own and no other's", () => {
  const positions = createPositions();
  const other = at("b", 0, 10);
  positions.keep(other);
  for (let from = 0; from < 100; from += 10) positions.keep(at("a", from, 10));
  expect(positions.find("a", 90).from).toBe(90);
  expect(() => positions.find("a", 89)).toThrow("no longer");
  expect(positions.find("b", 10)).toBe(other);
});

test("a statement run again from its start lets go of its own pages alone", () => {
  const positions = createPositions();
  positions.keep(at("a", 0, 1));
  positions.keep(at("b", 0, 1));
  positions.drop("a");
  expect(() => positions.find("a", 0)).toThrow("no longer");
  expect(positions.find("b", 0).statement).toBe("b");
});

test("at most four are held, and 8 MiB together, the oldest let go first", () => {
  const positions = createPositions();
  for (const name of ["a", "b", "c", "d", "e"]) positions.keep(at(name, 0, 1));
  expect(() => positions.find("a", 0)).toThrow("no longer");
  expect(positions.find("b", 0).statement).toBe("b");
  positions.keep(at("large", 0, 1, 8 * 1_048_576 - 10));
  expect(positions.find("e", 0).statement).toBe("e");
  expect(() => positions.find("d", 0)).toThrow("no longer");
  // The newest is kept whatever its size, or a large page could never be continued.
  positions.keep(at("larger", 0, 1, 9 * 1_048_576));
  expect(positions.find("larger", 0).statement).toBe("larger");
  expect(() => positions.find("large", 0)).toThrow("no longer");
});

test("what a reader keeps counts with the rows it brought", () => {
  const positions = createPositions();
  positions.keep(at("a", 0, 1));
  positions.keep({ ...at("b", 0, 1), reader: reader(8 * 1_048_576) });
  expect(() => positions.find("a", 0)).toThrow("no longer");
  expect(positions.find("b", 0).statement).toBe("b");
});
