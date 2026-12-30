/** The times, days, durations and intervals, each a whole number of the server's. */
import { expect, test } from "bun:test";
import { writtenAs } from "../../src/times";

test.each([
  ["TimestampSecond", BigInt("1709210096"), "2024-02-29T12:34:56Z"],
  ["TimestampSecond", BigInt("-1"), "1969-12-31T23:59:59Z"],
  ["TimestampMillisecond", BigInt("1709210096123"), "2024-02-29T12:34:56.123Z"],
  ["TimestampMillisecond", BigInt("-500"), "1969-12-31T23:59:59.500Z"],
  ["TimestampMillisecond", BigInt("-62135596800000"), "0001-01-01T00:00:00.000Z"],
  ["TimestampMicrosecond", BigInt("1709210096123456"), "2024-02-29T12:34:56.123456Z"],
  ["TimestampNanosecond", BigInt("1709210096123456789"), "2024-02-29T12:34:56.123456789Z"],
  ["TimestampNanosecond", BigInt("-1"), "1969-12-31T23:59:59.999999999Z"],
  ["TimestampNanosecond", BigInt("0"), "1970-01-01T00:00:00.000000000Z"],
  ["TimestampSecond", BigInt("253402300799"), "9999-12-31T23:59:59Z"],
  ["TimestampSecond", BigInt("253402300800"), undefined],
  ["TimestampSecond", BigInt("-62167219200"), "0000-01-01T00:00:00Z"],
  ["TimestampSecond", BigInt("-62167219201"), undefined],
  ["TimestampSecond", BigInt("9223372036854775807"), undefined],
  ["Date", BigInt("19782"), "2024-02-29"],
  ["Date", BigInt("-1"), "1969-12-31"],
  ["Date", BigInt("2932896"), "9999-12-31"],
  ["Date", BigInt("2932897"), undefined],
  ["TimeSecond", BigInt("86399"), "23:59:59"],
  ["TimeSecond", BigInt("86400"), undefined],
  ["TimeMillisecond", BigInt("1002"), "00:00:01.002"],
  ["TimeNanosecond", BigInt("45296000000001"), "12:34:56.000000001"],
  ["TimeNanosecond", BigInt("-1"), undefined],
  ["DurationSecond", BigInt("5"), "5 s"],
  ["DurationMillisecond", BigInt("-1500"), "-1500 ms"],
  ["DurationMicrosecond", BigInt("7"), "7 us"],
  ["DurationNanosecond", BigInt("9007199254740993"), "9007199254740993 ns"],
  ["IntervalMonthDayNano", BigInt("3600000000000"), "01:00:00"],
  ["IntervalMonthDayNano", BigInt("18446740473709551616"), "-01:00:00"],
  ["IntervalMonthDayNano", BigInt("0"), "00:00:00"],
  ["IntervalMonthDayNano", BigInt("1500000000"), "00:00:01.5"],
  ["IntervalMonthDayNano", BigInt("100000000000"), "00:01:40"],
  ["IntervalMonthDayNano", BigInt("90000000000000"), "25:00:00"],
  ["IntervalMonthDayNano", BigInt("1") << BigInt("64"), undefined],
  ["IntervalMonthDayNano", BigInt("-1"), undefined],
])("%s %p", (type, value, written) => {
  expect(writtenAs(type)?.(value)).toBe(written as string);
});

test("another type has no form of its own", () => {
  for (const type of ["Int64", "String", "TimestampMinute", "Timestamp", "xDate", ""]) {
    expect(writtenAs(type)).toBeUndefined();
  }
});

test("every second of some days is the one the runtime writes", () => {
  const write = writtenAs("TimestampMillisecond");
  for (let at = -200_000_123_456; at < 2_000_000_000_000; at += 1_234_567_891) {
    expect(write?.(BigInt(at))).toBe(new Date(at).toISOString());
  }
});
