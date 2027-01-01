/**
 * The editor's text as a request: lines over a range, or a metric at one instant or over a range. The text itself goes
 * to the server as it was typed, since its first line is a comment there.
 */
import { type Direction, readRangeLine, type Refusal } from "./range-line";
import { FIRST_NANOSECOND, nowNanos } from "./times";

export type LokiRequest =
  | {
      readonly form: "lines";
      readonly query: string;
      readonly start: bigint;
      readonly end: bigint;
      readonly direction: Direction;
      readonly limit?: number;
      /** Whether the first line says where the range begins or ends. */
      readonly rangeStated: boolean;
    }
  | { readonly form: "instant"; readonly query: string; readonly time: bigint; readonly limit?: number }
  | {
      readonly form: "range";
      readonly query: string;
      readonly start: bigint;
      readonly end: bigint;
      readonly stepMs: number;
      readonly limit?: number;
    };

/** The form of one kind of request. */
export type RequestOf<Form extends LokiRequest["form"]> = Extract<LokiRequest, { readonly form: Form }>;

const MAX_BYTES = 131_071;
const HOUR_MS = 3_600_000;
const NANOS_PER_MILLI = BigInt(1_000_000);
/** How many points a range has where the text names no step: the server's own rule, which it applies by itself. */
const POINTS = 250;

/**
 * The place of the first sign of `text` that is no white space, comment or `(` where those are passed over, or its
 * length where there is none. A comment that never ends is that sign.
 */
function firstSign(text: string, passes: string): number {
  let at = text.startsWith("\ufeff") ? 1 : 0;
  while (at < text.length) {
    const sign = text[at] as string;
    if (passes.includes(sign)) at += 1;
    else if (sign === "#" || text.startsWith("//", at)) {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      if (end === -1) return at;
      at = end + 2;
    } else return at;
  }
  return at;
}

const BLANKS = " \t\r\n";

/** Whether `text` reads lines: only a selector of streams stands first there, inside parentheses or not. */
export function isLogQuery(text: string): boolean {
  return text[firstSign(text, `${BLANKS}(`)] === "{";
}

const refused = (sentence: string): Refusal => ({ refusal: `${sentence} Nothing was sent.` });

export function readRequest(query: string, now: bigint = nowNanos()): LokiRequest | Refusal {
  if (Buffer.byteLength(query, "utf8") > MAX_BYTES) {
    return refused(`The query is longer than ${MAX_BYTES.toLocaleString("en-US")} bytes, the most Loki reads.`);
  }
  if (firstSign(query, BLANKS) === query.length) return refused("There is no query to run.");
  const line = readRangeLine(query) ?? {};
  if ("refusal" in line) return line;
  const { since, from, to, direction, step } = line;
  const limit = line.limit === undefined ? {} : { limit: line.limit };

  for (const [name, time] of Object.entries({ from, to })) {
    if (time !== undefined && time <= FIRST_NANOSECOND) {
      return refused(`${name} takes a time after 1970-01-01T00:00:10Z.`);
    }
  }
  const end = to ?? now;
  const begin = from ?? end - BigInt(since ?? HOUR_MS) * NANOS_PER_MILLI;
  if (from !== undefined && from >= end) return refused("from must be before to.");
  const start = begin < FIRST_NANOSECOND ? FIRST_NANOSECOND : begin;

  if (isLogQuery(query)) {
    if (step !== undefined) return refused("step is for a metric query, and this one reads lines.");
    const rangeStated = since !== undefined || from !== undefined || to !== undefined;
    return { form: "lines", query, start, end, direction: direction ?? "backward", ...limit, rangeStated };
  }
  if (direction !== undefined) return refused("direction orders lines, and this is a metric query.");
  if (since === undefined && from === undefined && step === undefined) {
    return { form: "instant", query, time: end, ...limit };
  }
  const seconds = Math.max(1, Math.floor(Number((end - start) / NANOS_PER_MILLI) / 1_000 / POINTS));
  return { form: "range", query, start, end, stepMs: step ?? seconds * 1_000, ...limit };
}
