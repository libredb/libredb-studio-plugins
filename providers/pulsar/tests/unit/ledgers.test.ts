/** The stored entries of a topic when a read begins, and the way from one place to the next. */
import { describe, expect, test } from "bun:test";
import { parseExact } from "../../src/answer";
import { lastPlace, type Place, placeBefore, placeBehind, placeOf, placesFrom, spanOf } from "../../src/ledgers";

const span = (confirmed: string, ...ledgers: (readonly [id: string, entries: number])[]) =>
  spanOf(
    parseExact(
      `{"lastConfirmedEntry":"${confirmed}","ledgers":[${ledgers
        .map(([id, entries]) => `{"ledgerId":${id},"entries":${entries}}`)
        .join(",")}]}`,
    ),
  );
const written = (place: Place | undefined) =>
  place === undefined ? undefined : `${place.at}/${place.entry}/${place.skip}`;
const THREE = span("9:4", ["3", 2], ["5", 1], ["9", 0]);

describe("the span", () => {
  test("ends at the last confirmed entry, which the ledger that is written to does not count", () => {
    expect(THREE.map(({ id, last }) => `${id}:${last}`)).toEqual(["3:1", "5:0", "9:4"]);
  });

  test("leaves out ledgers without an entry, and those behind the end", () => {
    expect(span("7:-1", ["7", 0])).toEqual([]);
    expect(span("9:-1", ["3", 2], ["4", 0], ["9", 0]).map(({ id }) => Number(id))).toEqual([3]);
    expect(span("3:1", ["3", 2], ["9", 4]).map(({ id, last }) => `${id}:${last}`)).toEqual(["3:1"]);
    expect(span("-1:-1")).toEqual([]);
  });

  test("has every digit of a ledger's number", () => {
    expect(span("9007199254740993:0", ["9007199254740993", 0])[0]?.id).toBe(BigInt("9007199254740993"));
  });

  test("leaves out a ledger that is none, and is refused without an end", () => {
    expect(
      spanOf({ lastConfirmedEntry: "3:0", ledgers: [{ ledgerId: "x" }, 7, { ledgerId: 3, entries: 0 }] }),
    ).toHaveLength(1);
    for (const stats of [{}, { lastConfirmedEntry: 7 }, { lastConfirmedEntry: "MARKER" }]) {
      expect(() => spanOf(stats)).toThrow("The server is no Pulsar broker or proxy.");
    }
  });
});

test("the places follow each other through the ledgers, both ways", () => {
  const first = placeOf(THREE, { ledger: BigInt(0), entry: BigInt(0), batch: undefined });
  const all = placesFrom(THREE, first, 100).map(written);
  expect(all).toEqual(["0/0/0", "0/1/0", "1/0/0", "2/0/0", "2/1/0", "2/2/0", "2/3/0", "2/4/0"]);
  expect(placesFrom(THREE, lastPlace(THREE), 100, placeBefore).map(written)).toEqual(all.toReversed());
  expect(placesFrom(THREE, first, 3)).toHaveLength(3);
  expect(placeBehind(THREE, lastPlace(THREE) as Place)).toBeUndefined();
  expect(lastPlace([])).toBeUndefined();
});

test("a message is found by its id, or the first one behind it", () => {
  const at = (ledger: number, entry: number, batch?: number) =>
    written(placeOf(THREE, { ledger: BigInt(ledger), entry: BigInt(entry), batch }));
  expect(at(3, 1)).toBe("0/1/0");
  expect(at(3, 1, 12)).toBe("0/1/12");
  expect(at(3, 2, 12)).toBe("1/0/0");
  expect(at(4, 7, 12)).toBe("1/0/0");
  expect(at(9, 4)).toBe("2/4/0");
  expect(at(9, 5)).toBeUndefined();
  expect(at(10, 0)).toBeUndefined();
});
