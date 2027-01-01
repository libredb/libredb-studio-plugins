/** Milliseconds as text, and the text of a time as milliseconds. */
import { describe, expect, test } from "bun:test";
import { isoMillis, isoSeconds, nowMillis, readInstant, readStamp } from "../../src/times";

test.each([
  [1798754545123, "2026-12-31T22:02:25.123Z"],
  [0, "1970-01-01T00:00:00.000Z"],
  [1, "1970-01-01T00:00:00.001Z"],
  [Date.UTC(9999, 11, 31, 23, 59, 59, 999), "9999-12-31T23:59:59.999Z"],
])("%i is written and read with its milliseconds", (ms, text) => {
  expect([isoMillis(ms), readInstant(text), readStamp(text)]).toEqual([text, ms, ms]);
});

test("a notice shows seconds", () => {
  expect(isoSeconds(1798754545923)).toBe("2026-12-31T22:02:25Z");
});

test("now is one millisecond ahead, so a message of this very millisecond is inside a range that ends now", () => {
  const before = Date.now();
  expect(nowMillis()).toBeGreaterThan(before);
  expect(nowMillis() - before).toBeLessThan(1_000);
});

test.each([undefined, 5, "", "2026-12-31T22:02:25Z", "2026-12-31T22:02:25.123+01:00", "2026-13-31T22:02:25.123Z"])(
  "%j is no time of a message",
  (text) => {
    expect(readStamp(text)).toBeUndefined();
  },
);

describe("a time that is typed", () => {
  test.each([
    ["2027-01-01T08:00:00Z", "2027-01-01T08:00:00.000Z"],
    ["2027-01-01T08:00Z", "2027-01-01T08:00:00.000Z"],
    ["2027-01-01T08:00:00.5Z", "2027-01-01T08:00:00.500Z"],
    ["2027-01-01T08:00:00+05:30", "2027-01-01T02:30:00.000Z"],
    ["2027-01-01T08:00:00-03:00", "2027-01-01T11:00:00.000Z"],
    ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000Z"],
  ])("%s", (typed, read) => {
    expect(isoMillis(readInstant(typed) as number)).toBe(read);
  });

  test.each([
    "2027-01-01T08:00:00",
    "2027-01-01",
    "2027-02-30T00:00:00Z",
    "2027-02-29T00:00:00Z",
    "2027-13-01T00:00:00Z",
    "2027-01-01T24:00:00Z",
    "2027-01-01T08:60:00Z",
    "2027-01-01T08:00:60Z",
    "2027-01-01T08:00:00.1234Z",
    "2027-01-01T08:00:00+24:00",
    "2027-01-01T08:00:00+05:60",
    "2027-01-01T08:00:00+0530",
    "1969-12-31T23:59:59Z",
    "1970-01-01T00:00:00+01:00",
    "9999-12-31T23:59:59-01:00",
    "1798754545",
    "",
  ])("%j is none", (typed) => {
    expect(readInstant(typed)).toBeUndefined();
  });
});
