/** Times of the server, which keeps whole milliseconds since 1970: each is a number from its text to its text. */

/** The last millisecond a time of four digits for the year can name. */
const LAST_MILLISECOND = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** ISO text in UTC with milliseconds, as the server writes a time and takes one. */
export const isoMillis = (ms: number): string => new Date(ms).toISOString();

/** ISO text in UTC with seconds, for a sentence. */
export const isoSeconds = (ms: number): string => `${isoMillis(ms).slice(0, 19)}Z`;

/** The present and one millisecond, since a range ends before its end: a message of this very millisecond is inside. */
export const nowMillis = (): number => Date.now() + 1;

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The millisecond of a time as the server writes that of a message, or undefined for another text. */
export function readStamp(text: unknown): number | undefined {
  if (typeof text !== "string" || !STAMP.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** The millisecond of a time that states its zone, or undefined for a text that is none between 1970 and 9999. */
export function readInstant(text: string): number | undefined {
  const [, day, time, second = "00", fraction = "", sign, hours = "00", minutes = "00"] = INSTANT.exec(text) ?? [];
  const written = `${day}T${time}:${second}.${fraction.padEnd(3, "0")}Z`;
  const utc = new Date(written);
  // A day that is not in the calendar is refused, or read as one of the next month.
  if (Number.isNaN(utc.getTime()) || utc.toISOString() !== written) return undefined;
  if (Number(hours) > 23 || Number(minutes) > 59) return undefined;
  const offset = (Number(hours) * 60 + Number(minutes)) * 60_000 * (sign === "-" ? -1 : 1);
  const ms = utc.getTime() - offset;
  return ms >= 0 && ms <= LAST_MILLISECOND ? ms : undefined;
}
