/**
 * The range a request reads. A query may state one itself with a filter on `_time`, which only the server reads, so it
 * is asked for what it found. Its answer serves the sentences and a table over time. Lines and rows are asked for
 * without it: the filter stands in the query, and the run's present, sent as `time`, keeps it the same on each page.
 */
import { isObject } from "./answer";
import type { Send } from "./client";
import { notVictoriaLogs } from "./errors";
import { lastHour, type LogRequest, type Range } from "./request";
import { isoNanos, readServerTime } from "./times";

const ONE = BigInt(1);

/** The ends of the server's count, which is a signed one of 64 bits: a side that stands there is open. */
const FIRST = -(ONE << BigInt(63));
const BEHIND_LAST = ONE << BigInt(63);
const OPEN: Range = { start: FIRST, end: BEHIND_LAST };

export const isOpenStart = ({ start }: Range): boolean => start <= FIRST;
export const isOpenEnd = ({ end }: Range): boolean => end >= BEHIND_LAST;

export interface ReadRange {
  /** What a request states, open at a side the query or nothing limits. */
  readonly window: Range;
  /** What is read, for a sentence; undefined where every range is switched off. */
  readonly told: Range | undefined;
  /** Whether nothing states a range, so the last hour is read. */
  readonly assumed: boolean;
  /** The run's present. */
  readonly now: bigint;
}

/** The range the server found in `query`, or undefined where it found none. */
async function ownRange(send: Send, query: string): Promise<Range | undefined> {
  const { data } = await send({ route: "timeRange", params: { query } });
  const { start, end, hasTimeFilter } = isObject(data) ? data : {};
  if (hasTimeFilter === false) return undefined;
  const [first, last] = [start, end].map((time) => (typeof time === "string" ? readServerTime(time) : undefined));
  if (hasTimeFilter !== true || first === undefined || last === undefined) throw notVictoriaLogs();
  return { start: first, end: last + ONE };
}

/** The range of `request`, which may take one request to the server. */
export async function rangeOf(send: Send, { query, range, rangeStated, now }: LogRequest): Promise<ReadRange> {
  if (range === "none") return { window: OPEN, told: undefined, assumed: false, now };
  if (range !== "own") return { window: range, told: range, assumed: !rangeStated, now };
  const own = await ownRange(send, query);
  if (own !== undefined) return { window: OPEN, told: own, assumed: false, now };
  const hour = lastHour(now);
  return { window: hour, told: hour, assumed: true, now };
}

/** A pipe that keeps the lines of `window`, for a query whose own range has to stay as it is. */
export function pipeFor(window: Range): string {
  const from = isOpenStart(window) ? "" : `_time:>=${isoNanos(window.start)}`;
  const to = isOpenEnd(window) ? "" : `_time:<${isoNanos(window.end)}`;
  return `| filter ${[from, to].filter((each) => each !== "").join(" ")}`;
}

/** The parameters of a request for what stands in `window`. */
export function timesOf(window: Range, now: bigint): Readonly<Record<string, string>> {
  return {
    time: isoNanos(now),
    ...(isOpenStart(window) ? {} : { start: isoNanos(window.start) }),
    ...(isOpenEnd(window) ? {} : { end: isoNanos(window.end) }),
  };
}
