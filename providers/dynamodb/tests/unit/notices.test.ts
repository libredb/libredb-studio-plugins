/** What a run says of its cost, and when it says nothing. */
import { expect, test } from "bun:test";
import { createUsage } from "../../src/notices";

const units = (CapacityUnits: number) => ({ ConsumedCapacity: { TableName: "t", CapacityUnits } });

function said(
  answers: readonly Readonly<Record<string, unknown>>[],
  rows: number,
  how: Partial<Parameters<ReturnType<typeof createUsage>["notice"]>[0]> = {},
) {
  const usage = createUsage();
  for (const answer of answers) usage.count(answer);
  return usage.notice({ rows, partiql: false, writes: false, ...how });
}

test("one request that evaluated what it answered says nothing", () => {
  expect(said([{ Items: [], ScannedCount: 3, ...units(0.5) }], 3)).toBeUndefined();
  expect(said([{ ScannedCount: 3 }], 3)).toBeUndefined();
  expect(said([{}], 0, { partiql: true })).toBeUndefined();
});

test("several requests, a filter and PartiQL say what they cost", () => {
  expect(
    said(
      [
        { ScannedCount: 1_200, ...units(128.5) },
        { ScannedCount: 34, ...units(1) },
      ],
      7,
    ),
  ).toBe("2 requests evaluated 1,234 items and answered 7, for 129.5 read units.");
  expect(said([{ ScannedCount: 10 }], 1)).toBe("1 request evaluated 10 items and answered 1.");
  expect(said([units(1)], 5, { partiql: true })).toBe("1 request answered 5 items, for 1 read unit.");
  expect(said([units(0.1), units(0.2)], 5, { partiql: true })).toBe("2 requests answered 5 items, for 0.3 read units.");
});

test("a write says its units, where the server states them", () => {
  expect(said([units(2)], 1, { writes: true })).toBe("The write used 2 write units.");
  expect(said([units(1)], 1, { writes: true, partiql: true })).toBe("The write used 1 write unit.");
  expect(said([{}], 1, { writes: true })).toBeUndefined();
});

test("figures of another form are not counted", () => {
  expect(said([{ ScannedCount: "9", ConsumedCapacity: null }, { ConsumedCapacity: { CapacityUnits: "1" } }], 0)).toBe(
    "2 requests answered 0 items.",
  );
});

test("a count says what several requests evaluated", () => {
  const usage = createUsage();
  usage.count({ ScannedCount: 40, ...units(1.5) });
  expect(usage.countNotice()).toBeUndefined();
  usage.count({ ScannedCount: 6, ...units(0.5) });
  expect(usage.countNotice()).toBe("2 requests evaluated 46 items, for 2 read units.");
});
