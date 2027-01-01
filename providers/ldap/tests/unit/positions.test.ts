/** The pages a session holds so that a result goes on where it stopped: which one is found, and what is let go. */
import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import type { Connection } from "../../src/connection";
import type { Entry } from "../../src/messages";
import { NOWHERE_ELSE } from "../../src/notices";
import { createPositions, type Position } from "../../src/positions";

const ended: string[] = [];
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again, the server ended it, ten minutes passed or other results took its place. Run the statement again.";

function at(statement: string, from: number, count: number, { weight = 10, isOpen = true } = {}): Position {
  const connection = { isOpen, close: () => ended.push(statement) } as unknown as Connection;
  return {
    statement,
    from,
    entries: Array.from({ length: count }, (): Entry => ({ dn: "", attributes: [], withheld: [], weight: 1 })),
    rest: { connection, cookie: Buffer.from("c") },
    cut: undefined,
    atMost: undefined,
    elsewhere: NOWHERE_ELSE,
    weight,
  };
}
const endedNow = (): readonly string[] => ended.splice(0);

describe("a page", () => {
  test("is found by its text and a row it holds, or its end, and is then the caller's", () => {
    const positions = createPositions();
    const page = at("a", 500, 10);
    for (const offset of [500, 505, 510]) {
      positions.keep(page);
      expect(positions.claim("a", offset)).toBe(page);
      expect(() => positions.claim("a", offset)).toThrow(NOT_HELD);
    }
    positions.keep(page);
    for (const [statement, offset] of [
      ["a", 499],
      ["a", 511],
      ["b", 505],
    ] as const) {
      expect(() => positions.claim(statement, offset)).toThrow(NOT_HELD);
    }
    expect(endedNow()).toEqual([]);
  });

  test("whose connection the server closed is not gone on with", () => {
    const positions = createPositions();
    positions.keep(at("a", 0, 10, { isOpen: false }));
    expect(() => positions.claim("a", 5)).toThrow(NOT_HELD);
  });

  test("of a result that is over needs no connection", () => {
    const positions = createPositions();
    positions.keep({ ...at("a", 0, 10), rest: undefined });
    expect(positions.claim("a", 9).from).toBe(0);
  });
});

describe("what is let go ends its connection", () => {
  test("a result holds one page, and no other's", () => {
    const positions = createPositions();
    positions.keep(at("b", 0, 10));
    positions.keep(at("a", 0, 10));
    positions.keep(at("a", 10, 10));
    expect(endedNow()).toEqual(["a"]);
    positions.drop("a");
    expect(endedNow()).toEqual(["a"]);
    expect(positions.claim("b", 10).statement).toBe("b");
    expect(endedNow()).toEqual([]);
  });

  test("four are held, and 32 MiB together, the oldest let go first", () => {
    const positions = createPositions();
    for (const name of ["a", "b", "c", "d", "e"]) positions.keep(at(name, 0, 1));
    expect(endedNow()).toEqual(["a"]);
    positions.keep(at("large", 0, 1, { weight: BOUNDS.heldBytes - 10 }));
    expect(endedNow().toSorted()).toEqual(["b", "c", "d"]);
    // The newest is kept whatever its size, or a large page could never be continued.
    positions.keep(at("larger", 0, 1, { weight: BOUNDS.heldBytes + 1 }));
    expect(endedNow().toSorted()).toEqual(["e", "large"]);
    expect(positions.claim("larger", 0).statement).toBe("larger");
  });

  test("the time of a page, and the end of a session", async () => {
    const positions = createPositions(20);
    positions.keep(at("a", 0, 1));
    await Bun.sleep(50);
    expect(endedNow()).toEqual(["a"]);
    positions.keep(at("b", 0, 1));
    positions.clear();
    await Bun.sleep(50);
    expect(endedNow()).toEqual(["b"]);
  });
});
