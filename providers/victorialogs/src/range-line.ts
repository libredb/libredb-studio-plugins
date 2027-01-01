/**
 * The range line: the time range, the limit, the direction and the step of a query, written into its first line as a
 * comment of LogsQL, so the same text runs elsewhere too. Only this reader takes them, and a refusal names what is
 * taken and never repeats a value.
 *
 * The server ends a comment at a LINE FEED alone, so the line is cut there and nowhere else.
 */
import { shownSentence } from "./shown";
import { readInstant } from "./times";

export type Direction = "backward" | "forward";

export interface RangeLine {
  /** Milliseconds. */
  readonly since?: number;
  readonly from?: bigint;
  readonly to?: bigint;
  readonly limit?: number;
  readonly direction?: Direction;
  /** Milliseconds. */
  readonly step?: number;
}

export interface Refusal {
  readonly refusal: string;
}

type Name = keyof RangeLine;

const MAX_LIMIT = 1_000_000;
const MAX_NAME_SHOWN = 40;
const UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const MAX_DURATION_MS = 3_650 * UNITS.d;
const DURATION = /^(?:[0-9]{1,9}(?:ms|[smhdw]))+$/;
const DURATION_PART = /([0-9]+)(ms|[smhdw])/g;
const LIMIT = /^[1-9][0-9]{0,6}$/;

function durationOf(text: string): number | undefined {
  if (!DURATION.test(text)) return undefined;
  let ms = 0;
  for (const [, count, unit] of text.matchAll(DURATION_PART)) ms += Number(count) * UNITS[unit as keyof typeof UNITS];
  return ms > 0 && ms <= MAX_DURATION_MS ? ms : undefined;
}

function limitOf(text: string): number | undefined {
  const limit = LIMIT.test(text) ? Number(text) : 0;
  return limit > 0 && limit <= MAX_LIMIT ? limit : undefined;
}

const directionOf = (text: string): Direction | undefined =>
  text === "backward" || text === "forward" ? text : undefined;

interface Reader {
  /** What the name takes, as its refusal ends. */
  readonly takes: string;
  read(text: string): number | bigint | string | undefined;
}

const DURATIONS: Reader = {
  takes: "takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days",
  read: durationOf,
};
const INSTANTS: Reader = { takes: "takes a time with its zone, such as 2027-01-01T08:00:00Z", read: readInstant };

const READERS: ReadonlyMap<string, Reader> = new Map<Name, Reader>([
  ["since", DURATIONS],
  ["from", INSTANTS],
  ["to", INSTANTS],
  ["limit", { takes: "takes a whole number from 1 to 1,000,000", read: limitOf }],
  ["direction", { takes: "is backward, the newest line first, or forward", read: directionOf }],
  ["step", DURATIONS],
]);

/** The names the first line takes. */
export const RANGE_NAMES: readonly string[] = [...READERS.keys()];

const refused = (sentence: string): Refusal => ({ refusal: `${sentence}. Nothing was sent.` });

const PAIR = /^([^=]+)=([^]*)$/;
const PAIR_FIRST = /^[A-Za-z_]+=/;
const OTHER_WORDS =
  "The first line holds a range and other words: write only name=value pairs in it, and the comment in the next line";
const TWO_STARTS = "since and from both state where the range begins: keep one of them";

/** The words of the first line that holds more than white space, where that line is a comment. */
function firstComment(text: string): readonly string[] | undefined {
  const start = text.startsWith("\ufeff") ? 1 : 0;
  const sign = /[^ \t\r\n]/g;
  sign.lastIndex = start;
  const at = sign.exec(text)?.index;
  if (at === undefined || text[at] !== "#") return undefined;
  const end = text.indexOf("\n", at);
  const line = text.slice(at + 1, end === -1 ? undefined : end).replace(/\r$/, "");
  return line.split(/[ \t]+/).filter((word) => word !== "");
}

/** The range line of `text`, undefined where it has none, or why it is not taken. */
export function readRangeLine(text: string): RangeLine | Refusal | undefined {
  const words = firstComment(text) ?? [];
  const [first = "", second = ""] = words;
  if (RANGE_NAMES.includes(first) && second.startsWith("=")) {
    return refused(`The first line takes no blank before =: write ${first}=value`);
  }
  if (!PAIR_FIRST.test(first)) {
    const holdsOne = words.some((word) => RANGE_NAMES.some((name) => word.startsWith(`${name}=`)));
    return holdsOne ? refused(OTHER_WORDS) : undefined;
  }
  const values = new Map<string, number | bigint | string>();
  for (const word of words) {
    const [, name, written = ""] = PAIR.exec(word) ?? [];
    if (name === undefined) return refused(OTHER_WORDS);
    const reader = READERS.get(name);
    if (reader === undefined) {
      const shown = shownSentence(name.slice(0, MAX_NAME_SHOWN).toWellFormed());
      return refused(`The first line takes since, from, to, limit, direction and step, and not ${shown}`);
    }
    if (values.has(name)) return refused(`The first line states ${name} twice`);
    const value = reader.read(written);
    if (value === undefined) return refused(`${name} ${reader.takes}`);
    values.set(name, value);
  }
  if (values.has("since") && values.has("from")) return refused(TWO_STARTS);
  return Object.fromEntries(values) as RangeLine;
}
