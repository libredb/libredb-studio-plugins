/**
 * Times, days, durations and intervals as the server sends them, whole numbers in a unit, written out. Every one is
 * counted in `BigInt`, since a nanosecond of today is past what a number holds.
 */

/** How many digits stand behind the second in each unit. */
const DIGITS: Readonly<Record<string, number>> = Object.freeze({
  Second: 0,
  Millisecond: 3,
  Microsecond: 6,
  Nanosecond: 9,
});
const SHORT: Readonly<Record<string, string>> = Object.freeze({
  Second: "s",
  Millisecond: "ms",
  Microsecond: "us",
  Nanosecond: "ns",
});

const ZERO = BigInt(0);
const MINUTE = BigInt(60);
const HOUR = BigInt(3_600);
const DAY = BigInt(86_400);
/** One more than the largest number of 64 bits. */
const PAST_64_BITS = BigInt(2) ** BigInt(64);
/** The seconds of the years 0 to 9999, which are written with four digits. */
const FIRST_SECOND = BigInt(-62_167_219_200);
const LAST_SECOND = BigInt(253_402_300_799);

/** Writes one whole number of the server, or answers undefined for one that is not written another way. */
export type Written = (value: bigint) => string | undefined;

/** `value` as whole seconds and the digits behind them; before 1970 the digits still count up. */
function split(value: bigint, digits: number): readonly [seconds: bigint, fraction: string] {
  const unit = BigInt(10) ** BigInt(digits);
  const part = ((value % unit) + unit) % unit;
  return [(value - part) / unit, digits === 0 ? "" : `.${part.toString().padStart(digits, "0")}`];
}

const isWritten = (seconds: bigint): boolean => seconds >= FIRST_SECOND && seconds <= LAST_SECOND;
const isoOf = (seconds: bigint): string => new Date(Number(seconds) * 1_000).toISOString();

const timestamp =
  (digits: number): Written =>
  (value) => {
    const [seconds, fraction] = split(value, digits);
    return isWritten(seconds) ? `${isoOf(seconds).slice(0, 19)}${fraction}Z` : undefined;
  };

const date: Written = (days) => (isWritten(days * DAY) ? isoOf(days * DAY).slice(0, 10) : undefined);

/** Seconds as hours, minutes and seconds; there may be more hours than a day has. */
function clock(seconds: bigint): string {
  const two = (count: bigint): string => count.toString().padStart(2, "0");
  return `${two(seconds / HOUR)}:${two((seconds / MINUTE) % MINUTE)}:${two(seconds % MINUTE)}`;
}

const time =
  (digits: number): Written =>
  (value) => {
    const [seconds, fraction] = split(value, digits);
    return seconds >= ZERO && seconds < DAY ? `${clock(seconds)}${fraction}` : undefined;
  };

/**
 * An interval without days and months: its nanoseconds are the lower 64 bits of the number, with a sign of their own.
 * The server sends no other interval.
 */
const interval: Written = (value) => {
  if (value < ZERO || value >= PAST_64_BITS) return undefined;
  const nanoseconds = BigInt.asIntN(64, value);
  const [seconds, fraction] = split(nanoseconds < ZERO ? -nanoseconds : nanoseconds, 9);
  return `${nanoseconds < ZERO ? "-" : ""}${clock(seconds)}${fraction.replace(/\.?0+$/, "")}`;
};

/** How the values of a time type are written, or undefined for another type. */
export function writtenAs(type: string): Written | undefined {
  if (type === "Date") return date;
  if (type === "IntervalMonthDayNano") return interval;
  const [, kind = "", unit = ""] =
    /^(Timestamp|Time|Duration)(Second|Millisecond|Microsecond|Nanosecond)$/.exec(type) ?? [];
  const digits = DIGITS[unit];
  if (digits === undefined) return undefined;
  if (kind === "Timestamp") return timestamp(digits);
  if (kind === "Time") return time(digits);
  return (value) => `${value} ${SHORT[unit]}`;
}
