/** The times the server sends as whole numbers, written out. A number that is no time of a calendar stays what it is. */

/** Writes one value of the server, or answers undefined for one that is not written another way. */
export type Written = (cell: unknown) => string | undefined;

/** Milliseconds since 1970 as `2024-02-29T12:34:56.789Z`. */
const instant: Written = (ms) => {
  const time = new Date(typeof ms === "number" ? ms : Number.NaN);
  return Number.isInteger(ms) && !Number.isNaN(time.getTime()) ? time.toISOString() : undefined;
};

const DAY_US = 86_400_000_000;
const two = (count: number): string => String(count).padStart(2, "0");

/** Seconds as hours and minutes, and seconds where there are some. */
function offsetOf(seconds: number): string {
  const [size, rest] = [Math.abs(seconds), Math.abs(seconds) % 60];
  const [hours, minutes] = [Math.floor(size / 3_600), Math.floor(size / 60) % 60];
  return `${seconds < 0 ? "-" : "+"}${two(hours)}:${two(minutes)}${rest === 0 ? "" : `:${two(rest)}`}`;
}

/** `[microseconds of the day, seconds of its zone]` as `12:34:56.789+02:00`. */
const timeOfDay: Written = (cell) => {
  const [us, zone] = Array.isArray(cell) && cell.length === 2 ? (cell as readonly unknown[]) : [];
  if (!Number.isInteger(us) || !Number.isInteger(zone)) return undefined;
  const count = us as number;
  if (count < 0 || count >= DAY_US) return undefined;
  const seconds = Math.floor(count / 1_000_000);
  const digits = String(count % 1_000_000)
    .padStart(6, "0")
    .replace(/0+$/, "");
  const clock = [Math.floor(seconds / 3_600), Math.floor(seconds / 60) % 60, seconds % 60].map(two).join(":");
  return `${clock}${digits === "" ? "" : `.${digits}`}${offsetOf(zone as number)}`;
};

/** How the values of a type are written, by its number (values.ts). */
export const WRITTEN: Readonly<Record<number, Written>> = Object.freeze({
  11: instant,
  15: (ms: unknown) => instant(ms)?.slice(0, -1),
  20: timeOfDay,
  24: (ms: unknown) => instant(ms)?.replace(/T.*/, ""),
});
