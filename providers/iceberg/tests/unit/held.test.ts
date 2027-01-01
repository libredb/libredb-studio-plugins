/** The results a session holds so that one goes on where it stopped: which one is found, and what is let go. */
import { expect, test } from "bun:test";
import { createHeld } from "../../src/held";
import type { Listing } from "../../src/pages";

const of = (weight = 10): Listing => ({
  columns: ["a"],
  count: 1,
  rowAt: () => [1],
  notices: [],
  whole: true,
  weight,
});

test("a result is found by its text, and one that is not held is refused", () => {
  const held = createHeld();
  const [first, second, other] = [of(), of(), of()];
  held.keep("a", first);
  held.keep("b", other);
  expect(held.find("a")).toBe(first);
  held.keep("a", second);
  expect([held.find("a"), held.find("b")]).toEqual([second, other]);
  held.drop("a");
  expect(() => held.find("a")).toThrow(
    "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.",
  );
  expect(held.find("b")).toBe(other);
});

test("at most four are held, and 8 MiB together, the oldest let go first", () => {
  const held = createHeld();
  const isHeld = (name: string): boolean => {
    try {
      return held.find(name) !== undefined;
    } catch {
      return false;
    }
  };
  for (const name of ["a", "b", "c", "d", "e"]) held.keep(name, of());
  expect(["a", "b", "c", "d", "e"].filter(isHeld)).toEqual(["b", "c", "d", "e"]);
  held.keep("large", of(8 * 1_048_576 - 10));
  expect(["b", "c", "d", "e", "large"].filter(isHeld)).toEqual(["e", "large"]);
  // The newest is kept whatever its size, or a large result could never be continued.
  held.keep("larger", of(9 * 1_048_576));
  expect(["e", "large", "larger"].filter(isHeld)).toEqual(["larger"]);
});
