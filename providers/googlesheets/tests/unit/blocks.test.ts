import { expect, test } from "bun:test";
import { fewerRows, MAX_CELLS, type Place, rowsToAsk } from "../../src/blocks";

const place = (more: Partial<Place>): Place => ({
  from: 1,
  bottom: 1_000,
  width: 26,
  hasHeader: true,
  wanted: undefined,
  most: Number.POSITIVE_INFINITY,
  ...more,
});

test("an ordinary sheet is one request, whatever the page", () => {
  expect(rowsToAsk(place({ wanted: 50 }))).toBe(999);
  expect(rowsToAsk(place({ bottom: 2_000, width: 25 }))).toBe(1_999);
});

test("a large one is asked for the rows of the page first, and for full blocks behind them", () => {
  expect(rowsToAsk(place({ bottom: 400_000, width: 25, wanted: 501 }))).toBe(501);
  expect(rowsToAsk(place({ bottom: 400_000, width: 25 }))).toBe(1_999);
  expect(rowsToAsk(place({ bottom: 400_000, width: 25, wanted: 5_000 }))).toBe(1_999);
});

test("one row at least is asked for, however wide", () => {
  expect(rowsToAsk(place({ width: 60_000 }))).toBe(1);
});

test("an answer that was too large is asked for with an eighth of its rows, down to one", () => {
  expect(rowsToAsk(place({ most: 10 }))).toBe(10);
  expect([999, 124, 15, 1].map(fewerRows)).toEqual([124, 15, 1, undefined]);
});

test("over many grids every row is asked for once, none past the grid and none left out", () => {
  let seed = 7;
  const random = (most: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return 1 + (seed % most);
  };
  for (let count = 0; count < 2_000; count += 1) {
    const { width, bottom, hasHeader, most } = {
      width: random(3_000),
      bottom: random(20_000),
      hasHeader: random(2) === 1,
      most: random(5) === 1 ? random(300) : Number.POSITIVE_INFINITY,
    };
    let wanted: number | undefined = random(3) === 1 ? undefined : random(5_000);
    let from = hasHeader ? 1 : 0;
    while (from < bottom) {
      const rows = rowsToAsk({ from, bottom, width, hasHeader, wanted, most });
      const cells = (rows + (hasHeader ? 1 : 0)) * width;
      if (rows < 1 || from + rows > bottom || (cells > MAX_CELLS && rows > 1)) {
        throw new Error(JSON.stringify({ from, bottom, width, rows }));
      }
      from += rows;
      wanted = undefined;
    }
    expect(from).toBe(Math.max(bottom, hasHeader ? 1 : 0));
  }
});
