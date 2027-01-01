/** Nanoseconds as text, with every digit, and the text of a time as nanoseconds. */
import { describe, expect, test } from "bun:test";
import {
  isoMillis,
  isoNanos,
  isoSeconds,
  LAST_NANOSECOND,
  nowNanos,
  readInstant,
  readServerTime,
} from "../../src/times";

test.each([
  [BigInt("1798754545123456789"), "2026-12-31T22:02:25.123456789Z"],
  [BigInt(0), "1970-01-01T00:00:00.000000000Z"],
  [BigInt(999_999), "1970-01-01T00:00:00.000999999Z"],
  [LAST_NANOSECOND, "2261-12-31T23:59:59.999999999Z"],
])("%s keeps all nine digits", (ns, text) => {
  expect(isoNanos(ns)).toBe(text);
  expect(readInstant(text)).toBe(ns);
});

test("a notice shows seconds, and a table over time milliseconds", () => {
  expect(isoSeconds(BigInt("1798754545923456789"))).toBe("2026-12-31T22:02:25Z");
  expect(isoMillis(1798754545.25)).toBe("2026-12-31T22:02:25.250Z");
  expect(isoMillis(-9026274223536)).toBeUndefined();
});

test("now is one millisecond ahead, so a line of this very millisecond is inside a range that ends now", () => {
  const before = BigInt(Date.now()) * BigInt(1_000_000);
  expect(nowNanos()).toBeGreaterThan(before);
  expect(nowNanos() - before).toBeLessThan(BigInt(1_000_000_000));
});

describe("a time of the server", () => {
  test.each([
    ["1677-09-21T00:12:43.145224192Z", -(BigInt(1) << BigInt(63))],
    ["2262-04-11T23:47:16.854775807Z", (BigInt(1) << BigInt(63)) - BigInt(1)],
    ["1969-12-31T23:59:59.999999999Z", -BigInt(1)],
    ["1969-12-31T23:59:59.9995Z", -BigInt(500_000)],
    ["2026-12-31T22:02:25Z", BigInt("1798754545000000000")],
    ["2026-12-31T22:02:25.12Z", BigInt("1798754545120000000")],
  ])("%s is read to its nanosecond, and written with all nine digits", (text, ns) => {
    expect(readServerTime(text)).toBe(ns);
    const [seconds, fraction = ""] = text.slice(0, -1).split(".");
    expect(isoNanos(ns)).toBe(`${seconds}.${fraction.padEnd(9, "0")}Z`);
  });

  test.each(["", "1798754545", "2026-12-31T22:02:25", "2026-02-30T00:00:00Z", "2026-12-31T22:02:25.1234567891Z"])(
    "%j is none",
    (text) => {
      expect(readServerTime(text)).toBeUndefined();
    },
  );
});

describe("a time that is typed", () => {
  test.each([
    ["2027-01-01T08:00:00Z", "2027-01-01T08:00:00.000000000Z"],
    ["2027-01-01T08:00Z", "2027-01-01T08:00:00.000000000Z"],
    ["2027-01-01T08:00:00.5Z", "2027-01-01T08:00:00.500000000Z"],
    ["2027-01-01T08:00:00+05:30", "2027-01-01T02:30:00.000000000Z"],
    ["2027-01-01T08:00:00-03:00", "2027-01-01T11:00:00.000000000Z"],
    ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000000000Z"],
  ])("%s", (typed, read) => {
    expect(isoNanos(readInstant(typed) as bigint)).toBe(read);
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
    "2027-01-01T08:00:00.1234567891Z",
    "2027-01-01T08:00:00+24:00",
    "2027-01-01T08:00:00+05:60",
    "2027-01-01T08:00:00+0530",
    "1969-12-31T23:59:59Z",
    "1970-01-01T00:00:00+01:00",
    "2262-01-01T00:00:00Z",
    "1798754545",
    "",
  ])("%j is none", (typed) => {
    expect(readInstant(typed)).toBeUndefined();
  });
});
