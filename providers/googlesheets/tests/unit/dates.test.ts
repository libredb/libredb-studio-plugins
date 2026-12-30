import { describe, expect, test } from "bun:test";
import path from "node:path";
import { dateText, timeText } from "../../src/dates";

const DAY = 86_400_000;
const LAST_MS = 1 - 1 / DAY;

describe("a serial number as a date", () => {
  test.each([
    [0, "1899-12-30"],
    [1, "1899-12-31"],
    [2, "1900-01-01"],
    [60, "1900-02-28"],
    [61, "1900-03-01"],
    [-1, "1899-12-29"],
    [46_021, "2025-12-30"],
    [46_386, "2026-12-30"],
    [45_351, "2024-02-29"],
    [36_585, "2000-02-29"],
    [-693_593, "0001-01-01"],
    [2_958_465, "9999-12-31"],
  ])("%d is %s", (serial, text) => {
    expect(dateText(serial, false)).toBe(text);
    expect(dateText(serial, true)).toBe(`${text}T00:00:00`);
  });

  test.each([
    [0.5, "1899-12-30T12:00:00"],
    [-0.5, "1899-12-29T12:00:00"],
    [46_386.416_666_666_664, "2026-12-30T10:00:00"],
    [46_386 + 0.25 / 86_400, "2026-12-30T00:00:00.250"],
    [46_386 + LAST_MS, "2026-12-30T23:59:59.999"],
    [46_387.999_999_999_9, "2027-01-01T00:00:00"],
    [2_958_465 + LAST_MS, "9999-12-31T23:59:59.999"],
  ])("%d has its time", (serial, text) => {
    expect(dateText(serial, true)).toBe(text);
    if (!text.endsWith("T00:00:00")) expect(dateText(serial, false)).toBe(text);
  });

  test("a rounding carries into the day, and a date alone stays one", () => {
    expect(dateText(46_387.999_999_999_9, false)).toBe("2027-01-01");
  });

  test.each([-693_594, 2_958_466, 1e300, -1e300])("%d is outside the years 1 to 9999", (serial) => {
    expect(dateText(serial, true)).toBeUndefined();
  });

  test("every day of 400 years is the calendar's own", () => {
    const epoch = Date.UTC(1899, 11, 30);
    const from = -36_159;
    for (let serial = from; serial < from + 146_097; serial += 1) {
      const expected = new Date(epoch + serial * DAY).toISOString().slice(0, 10);
      if (dateText(serial, false) !== expected) throw new Error(`${serial} is ${expected}`);
    }
  });
});

test.each([
  [0, "00:00:00"],
  [0.416_666_666_666_666_7, "10:00:00"],
  [LAST_MS, "23:59:59.999"],
  [1, "24:00:00"],
  [1.510_416_666_666_666_7, "36:15:00"],
  [-0.0625, "-01:30:00"],
  [-1e-12, "00:00:00"],
  [100, "2400:00:00"],
])("%d is the time %s", (serial, text) => {
  expect(timeText(serial)).toBe(text);
});

test("a time longer than the calendar stays a number", () => {
  expect(timeText(1e12)).toBeUndefined();
});

test("the zone of the machine changes nothing", () => {
  const source = path.join(import.meta.dir, "..", "..", "src", "dates.ts");
  const script = `const { dateText } = await import(${JSON.stringify(source)});
    console.log(dateText(46386.5, true), dateText(45381.09, true), dateText(0, false));`;
  const said = ["America/New_York", "Pacific/Kiritimati", "Europe/Berlin"].map((TZ) =>
    Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, TZ } }).stdout.toString(),
  );
  expect(new Set(said)).toEqual(new Set(["2026-12-30T12:00:00 2024-03-30T02:09:36 1899-12-30\n"]));
});
