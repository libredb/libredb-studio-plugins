/**
 * The editor's text as a request: lines, rows, or a table over time. The text itself goes to the server as it was
 * typed, since its first line is a comment there.
 */
import { readQuery } from "./kind";
import { type Direction, readRangeLine, type Refusal } from "./range-line";
import { nowNanos } from "./times";

/** What a request reads: `start` is inside, `end` is not. */
export interface Range {
  readonly start: bigint;
  readonly end: bigint;
}

interface Asked {
  readonly query: string;
  /** The run's present, which the server counts a time such as `_time:1h` back from. */
  readonly now: bigint;
  /**
   * What is read: the range the first line states, or the last hour where nothing states one; "own" for a text that
   * may state a range itself, which the server is asked for; "none" for one that switches every range off.
   */
  readonly range: Range | "own" | "none";
  /** Whether the first line says where the range begins or ends. */
  readonly rangeStated: boolean;
  /** Whether `_time` stands in the text, so a filter of its own may narrow the range. */
  readonly namesTime: boolean;
  readonly allowsPartial: boolean;
  readonly limit?: number;
}

export type LogRequest =
  /** `holdsQuery` is whether a query stands inside of this one, which has to read the same range on every page. */
  | (Asked & {
      readonly form: "lines";
      readonly direction: Direction;
      readonly holdsQuery: boolean;
      readonly hasPipes: boolean;
    })
  /** `rowsBy` is what decided that the query makes rows (kind.ts). */
  | (Asked & { readonly form: "rows"; readonly rowsBy: string })
  /** `shiftsTime` is whether an option of the query moves the times of its lines. */
  | (Asked & { readonly form: "steps"; readonly stepMs: number; readonly shiftsTime: boolean });

/** The form of one kind of request. */
export type RequestOf<Form extends LogRequest["form"]> = Extract<LogRequest, { readonly form: Form }>;

const MAX_BYTES = 131_072;
const HOUR_MS = 3_600_000;
const NANOS_PER_MILLI = BigInt(1_000_000);
const FIRST_NANOSECOND = BigInt(0);

const refused = (sentence: string): Refusal => ({ refusal: `${sentence} Nothing was sent.` });

/** The hour in front of `now`, which is read where no range is stated. */
export const lastHour = (now: bigint): Range => ({ start: now - BigInt(HOUR_MS) * NANOS_PER_MILLI, end: now });

export function readRequest(query: string, now: bigint = nowNanos()): LogRequest | Refusal {
  if (Buffer.byteLength(query, "utf8") > MAX_BYTES) {
    return refused(`The query is longer than ${MAX_BYTES.toLocaleString("en-US")} bytes.`);
  }
  const { rowsBy, empty, namesTime, allowsPartial, shiftsTime, ignoresRange, holdsQuery, hasPipes } = readQuery(query);
  if (empty) return refused("There is no query to run.");
  const line = readRangeLine(query) ?? {};
  if ("refusal" in line) return line;
  const { since, from, to, direction, step } = line;

  if (direction !== undefined && step !== undefined) {
    return refused("direction orders lines, and step asks for a table over time.");
  }
  if (direction !== undefined && rowsBy !== undefined) {
    return refused("direction orders lines, and this query makes rows: order them with | sort by.");
  }
  if (to !== undefined && to <= FIRST_NANOSECOND) return refused("to takes a time after 1970-01-01T00:00:00Z.");
  const end = to ?? now;
  if (from !== undefined && from >= end) return refused("from must be before to.");

  const switchesOff = ignoresRange && step === undefined;
  const rangeStated = since !== undefined || from !== undefined || to !== undefined;
  if (rangeStated && switchesOff) {
    return refused("The query's option ignore_global_time_filter switches the range of the first line off: keep one.");
  }
  const unstated = switchesOff ? "none" : namesTime ? "own" : lastHour(now);
  if (step !== undefined && shiftsTime && !rangeStated && namesTime) {
    return refused("The query's option time_offset moves its own range: state the range in the first line.");
  }
  const begin = from ?? end - BigInt(since ?? HOUR_MS) * NANOS_PER_MILLI;
  const stated = { start: begin < FIRST_NANOSECOND ? FIRST_NANOSECOND : begin, end };
  const asked: Asked = {
    query,
    now,
    range: rangeStated ? stated : unstated,
    rangeStated,
    namesTime,
    allowsPartial,
    ...(line.limit === undefined ? {} : { limit: line.limit }),
  };
  if (step !== undefined) return { form: "steps", ...asked, stepMs: step, shiftsTime };
  return rowsBy === undefined
    ? { form: "lines", ...asked, direction: direction ?? "backward", holdsQuery, hasPipes }
    : { form: "rows", ...asked, rowsBy };
}
