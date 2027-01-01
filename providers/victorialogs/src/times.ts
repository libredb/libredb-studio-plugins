/**
 * Times of the server, which counts nanoseconds since 1970: a JavaScript number holds none of today's, so each is a
 * bigint from its text to its text. Every time is sent as ISO text, since the server reads a number as seconds,
 * milliseconds, microseconds or nanoseconds by its size.
 */
const NANOS_PER_MILLI = BigInt(1_000_000);
const ZERO = BigInt(0);

/** The last nanosecond of 2261, the last whole year the server's 64-bit count reaches. */
export const LAST_NANOSECOND = BigInt("9214646399999999999");

/** ISO text in UTC with all nine digits. */
export function isoNanos(ns: bigint): string {
  // The remainder of a time before 1970 is negative, and its digits count from the millisecond before it.
  const rest = ((ns % NANOS_PER_MILLI) + NANOS_PER_MILLI) % NANOS_PER_MILLI;
  const millis = new Date(Number((ns - rest) / NANOS_PER_MILLI)).toISOString();
  return `${millis.slice(0, -1)}${String(rest).padStart(6, "0")}Z`;
}

/** ISO text in UTC with seconds, for a sentence. */
export function isoSeconds(ns: bigint): string {
  return `${isoNanos(ns).slice(0, 19)}Z`;
}

/** ISO text with milliseconds of a count of seconds, as a table over time states it; undefined outside of the calendar. */
export function isoMillis(seconds: number): string | undefined {
  const time = new Date(Math.round(seconds * 1_000));
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

/** The present and one millisecond, since a range ends before its end: a line of this very millisecond is inside. */
export function nowNanos(): bigint {
  return BigInt(Date.now() + 1) * NANOS_PER_MILLI;
}

/** The nanosecond of a UTC time to the second and the digits behind it, or undefined for a day no calendar has. */
function nanosOf(seconds: string, fraction: string): bigint | undefined {
  const written = `${seconds}.000Z`;
  const utc = new Date(written);
  // A day that is not in the calendar is refused, or read as one of the next month.
  if (Number.isNaN(utc.getTime()) || utc.toISOString() !== written) return undefined;
  return BigInt(utc.getTime()) * NANOS_PER_MILLI + BigInt(fraction.padEnd(9, "0"));
}

const SERVER_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

/** The nanosecond of a time as the server writes it, or undefined for a text that is none. */
export function readServerTime(text: string): bigint | undefined {
  const [, seconds, fraction = ""] = SERVER_TIME.exec(text) ?? [];
  return seconds === undefined ? undefined : nanosOf(seconds, fraction);
}

const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** The nanosecond of a time that states its zone, or undefined for a text that is none between 1970 and 2261. */
export function readInstant(text: string): bigint | undefined {
  const [, day, time, second = "00", fraction = "", sign, hours = "00", minutes = "00"] = INSTANT.exec(text) ?? [];
  const local = nanosOf(`${day}T${time}:${second}`, fraction);
  if (local === undefined || Number(hours) > 23 || Number(minutes) > 59) return undefined;
  const offset = BigInt((Number(hours) * 60 + Number(minutes)) * 60_000) * NANOS_PER_MILLI;
  const ns = sign === "-" ? local + offset : local - offset;
  return ns >= ZERO && ns <= LAST_NANOSECOND ? ns : undefined;
}
