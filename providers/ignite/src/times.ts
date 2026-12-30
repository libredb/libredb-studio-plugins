/**
 * Dates and times in the server's own words. It sends each as an instant, and the words it would print depend on the
 * zone of the node that answered: from 1900 on by the offset of that instant, before it by the zone's standard offset of
 * today, and before 15 October 1582 in the Julian calendar.
 */
import type { Moment } from "./values";

const FROM_1900 = Date.UTC(1900, 0, 1);
const GREGORIAN = Date.UTC(1582, 9, 15);
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** The last instant a date of the runtime reaches, each way. */
const FAR = 8.64e15;
/** How many hours the offsets are kept of. */
const MAX_KEPT = 50_000;

export interface Zone {
  /** False where the node named no zone the runtime knows, and the words are those of UTC. */
  readonly known: boolean;
  words(moment: Moment): string;
}

/** The offset of a zone at an instant, in ms. */
function offsetsOf(timeZone: string): (ms: number) => number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const at = (ms: number): number => {
    const parts = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts;
    return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(ms / 1_000) * 1_000;
  };
  const year = new Date().getUTCFullYear();
  const standard = Math.min(at(Date.UTC(year, 0, 1)), at(Date.UTC(year, 6, 1)));
  const kept = new Map<number, number>();
  /** The offset at the start of an hour, since asking for one costs more than a cell. */
  const atHour = (hour: number): number => {
    const found = kept.get(hour);
    if (found !== undefined) return found;
    if (kept.size === MAX_KEPT) kept.clear();
    const offset = at(hour * HOUR);
    kept.set(hour, offset);
    return offset;
  };
  return (ms) => {
    if (ms < FROM_1900) return standard;
    const hour = Math.floor(ms / HOUR);
    const offset = atHour(hour);
    return offset === atHour(hour + 1) ? offset : at(ms);
  };
}

const two = (value: number): string => String(value).padStart(2, "0");

/** The year, the month and the day of a day counted from 1970, in the calendar of its time. */
function dayWords(day: number): string {
  let [year, month, date] = [0, 0, 0];
  if (day * DAY >= GREGORIAN) {
    const at = new Date(day * DAY);
    [year, month, date] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()];
  } else {
    // The Julian calendar: a leap day every four years, counted in years that begin in March.
    const days = day + 2_472_670;
    const years = Math.floor((4 * days + 3) / 1_461);
    const rest = days - Math.floor((1_461 * years) / 4);
    const months = Math.floor((5 * rest + 2) / 153);
    date = rest - Math.floor((153 * months + 2) / 5) + 1;
    month = months + 3 - 12 * Math.floor(months / 10);
    year = years - 4_800 + Math.floor(months / 10);
  }
  return `${year < 0 ? "-" : ""}${String(Math.abs(year)).padStart(4, "0")}-${two(month)}-${two(date)}`;
}

/** The zone a node names, such as Europe/Rome or GMT+03:00, or UTC where it names none the runtime knows. */
export function zoneOf(name: string | undefined): Zone {
  let offset: ((ms: number) => number) | undefined;
  try {
    offset = name === undefined ? undefined : offsetsOf(name.replace(/^GMT(?=[+-])/, ""));
  } catch {
    // A zone of the server's own, which the runtime has no rules for.
  }
  return {
    known: offset !== undefined,
    words({ form, ms, nanos }) {
      if (Math.abs(ms) > FAR - DAY) return `${ms} ms`;
      const local = ms + (offset?.(ms) ?? 0);
      // A date is a midnight of the server's, and the nearest one is meant where its rules for the zone are not those here.
      if (form === "DATE") return dayWords(Math.round(local / DAY));
      const day = Math.floor(local / DAY);
      const second = Math.floor((local - day * DAY) / 1_000);
      const fraction = String((local - Math.floor(local / 1_000) * 1_000) * 1_000_000 + nanos).padStart(9, "0");
      const time = `${two(Math.floor(second / 3_600))}:${two(Math.floor(second / 60) % 60)}:${two(second % 60)}`;
      const digits = fraction.replace(/0+$/, "");
      const words = digits === "" ? time : `${time}.${digits}`;
      return form === "TIME" ? words : `${dayWords(day)} ${words}`;
    },
  };
}
