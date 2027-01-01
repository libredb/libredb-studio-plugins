/**
 * Times of the server, which counts nanoseconds since 1970: a JavaScript number holds none of today's, so each is a
 * bigint from its text to its text.
 */
const NANOS_PER_MILLI = BigInt(1_000_000);

/** The first time a request can name: the server reads a count of ten digits or fewer as seconds. */
export const FIRST_NANOSECOND = BigInt(10_000_000_000);

/** The last nanosecond of 2261, the last whole year the server's 64-bit count reaches. */
export const LAST_NANOSECOND = BigInt("9214646399999999999");

/** ISO text in UTC with all nine digits. */
export function isoNanos(ns: bigint): string {
  const millis = new Date(Number(ns / NANOS_PER_MILLI)).toISOString();
  return `${millis.slice(0, -1)}${String(ns % NANOS_PER_MILLI).padStart(6, "0")}Z`;
}

/** ISO text in UTC with seconds, for a sentence. */
export function isoSeconds(ns: bigint): string {
  return `${isoNanos(ns).slice(0, 19)}Z`;
}

/** ISO text with milliseconds of a count of seconds, as a metric states its time; undefined outside of the calendar. */
export function isoMillis(seconds: number): string | undefined {
  const time = new Date(Math.round(seconds * 1_000));
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

/** The present and one millisecond, since a range ends before its end: a line of this very millisecond is inside. */
export function nowNanos(): bigint {
  return BigInt(Date.now() + 1) * NANOS_PER_MILLI;
}

/** Milliseconds as the seconds a step is sent in. */
export function secondsOf(ms: number): string {
  return String(ms / 1_000);
}

const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** The nanosecond of a time that states its zone, or undefined for a text that is none between 1970 and 2261. */
export function readInstant(text: string): bigint | undefined {
  const [, day, time, second = "00", fraction = "", sign, hours = "00", minutes = "00"] = INSTANT.exec(text) ?? [];
  const written = `${day}T${time}:${second}.000Z`;
  const utc = new Date(written);
  // A day that is not in the calendar is refused, or read as one of the next month.
  if (Number.isNaN(utc.getTime()) || utc.toISOString() !== written) return undefined;
  if (Number(hours) > 23 || Number(minutes) > 59) return undefined;
  const offset = (Number(hours) * 60 + Number(minutes)) * 60_000 * (sign === "-" ? -1 : 1);
  const ns = BigInt(utc.getTime() - offset) * NANOS_PER_MILLI + BigInt(fraction.padEnd(9, "0"));
  return ns >= BigInt(0) && ns <= LAST_NANOSECOND ? ns : undefined;
}
