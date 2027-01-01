/**
 * The range line: the time range, the limit, the direction, the streams and the figures of a query, written as words
 * behind a `#` above it. Graylog's own language has no place for them. Only this reader takes them, and a refusal names
 * what is taken and never repeats a value.
 */
import { FIELD, type Figure, FUNCTIONS, readFigure } from "./figures";
import { shownSentence } from "./shown";
import { readInstant } from "./times";

export type Direction = "backward" | "forward";

export interface RangeLine {
  /** Milliseconds. */
  readonly since?: number;
  /** Milliseconds since 1970. */
  readonly from?: number;
  readonly to?: number;
  readonly limit?: number;
  readonly direction?: Direction;
  readonly step?: Step;
  /** Ids of streams. */
  readonly streams?: readonly string[];
  /** Names of fields. */
  readonly groups?: readonly string[];
  readonly metrics?: readonly Figure[];
}

/** A step as the server writes it, and its length. */
export interface Step {
  readonly text: string;
  readonly ms: number;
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

const STEP = /^([1-9][0-9]{0,4})([smhdw])$/;

/** The server takes one unit in a step, and no length below a second. */
function stepOf(text: string): Step | undefined {
  const [, count, unit] = STEP.exec(text) ?? [];
  return count === undefined ? undefined : { text, ms: Number(count) * UNITS[unit as keyof typeof UNITS] };
}

const STREAM = /^[0-9a-f]{24}$/;

/** The words of a list, each read by `readOne`, or undefined where one is not taken or there are more than `most`. */
function listOf<T>(text: string, most: number, readOne: (word: string) => T | undefined): readonly T[] | undefined {
  const words = text.split(",");
  if (words.length > most) return undefined;
  const items = words.map(readOne).filter((item) => item !== undefined);
  return items.length === words.length ? items : undefined;
}

const directionOf = (text: string): Direction | undefined =>
  text === "backward" || text === "forward" ? text : undefined;

interface Reader {
  /** What the name takes, as its refusal ends. */
  readonly takes: string;
  read(text: string): RangeLine[Name];
  /** What is wrong with a text that is nearly taken, where that says more than `takes`. */
  nearly?(text: string): string | undefined;
}

const DURATIONS: Reader = {
  takes: "takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days",
  read: durationOf,
};
const INSTANTS: Reader = {
  takes: "takes a time with its zone, such as 2027-01-01T08:00:00Z",
  read: readInstant,
  nearly: (text) =>
    /:[0-9]{2}\.[0-9]{4}/.test(text)
      ? "Graylog keeps whole milliseconds: write at most three digits behind the second"
      : undefined,
};

const READERS: ReadonlyMap<string, Reader> = new Map<Name, Reader>([
  ["since", DURATIONS],
  ["from", INSTANTS],
  ["to", INSTANTS],
  ["limit", { takes: "takes a whole number from 1 to 1,000,000", read: limitOf }],
  ["direction", { takes: "is backward, the newest message first, or forward", read: directionOf }],
  [
    "step",
    {
      takes: "takes a whole number up to 99,999 and one unit, s, m, h, d or w, such as 30s, 5m, 1h or 1d",
      read: stepOf,
    },
  ],
  [
    "streams",
    {
      takes:
        "takes up to 50 ids of streams with commas between them, each of 24 signs from 0 to 9 and a to f: click a stream to see its id",
      read: (text) => listOf(text, 50, (word) => (STREAM.test(word) ? word : undefined)),
    },
  ],
  [
    "groups",
    {
      takes:
        "takes up to 10 names of fields with commas between them, such as source,level, each of at most 200 signs without : or =",
      read: (text) => listOf(text, 10, (word) => (FIELD.test(word) ? word : undefined)),
    },
  ],
  [
    "metrics",
    {
      takes: `takes up to 20 figures with commas between them, such as count,avg:took_ms,percentile:took_ms:95, of ${FUNCTIONS.join(", ")}; a percentile is from 0 to 100`,
      read: (text) => listOf(text, 20, readFigure),
    },
  ],
]);

/** The names the first line takes. */
export const RANGE_NAMES: readonly string[] = [...READERS.keys()];

const refused = (sentence: string): Refusal => ({ refusal: `${sentence}. Nothing was sent.` });

const PAIR = /^([^=]+)=([^]*)$/;
const PAIR_FIRST = /^[A-Za-z_]+=/;
const OTHER_WORDS =
  "The first line holds a range and other words: write only name=value pairs in it, and the comment in the next line";
const TWO_STARTS = "since and from both state where the range begins: keep one of them";

/**
 * The range line of `words`, those behind the `#`, undefined where they are a comment, or why it is not taken.
 */
export function readRangeLine(words: readonly string[]): RangeLine | Refusal | undefined {
  const [first = "", second = ""] = words;
  if (RANGE_NAMES.includes(first) && second.startsWith("=")) {
    return refused(`The first line takes no blank before =: write ${first}=value`);
  }
  if (!PAIR_FIRST.test(first)) {
    const holdsOne = words.some((word) => RANGE_NAMES.some((name) => word.startsWith(`${name}=`)));
    return holdsOne ? refused(OTHER_WORDS) : undefined;
  }
  const values = new Map<string, RangeLine[Name]>();
  for (const word of words) {
    const [, name, written = ""] = PAIR.exec(word) ?? [];
    if (name === undefined) return refused(OTHER_WORDS);
    const reader = READERS.get(name);
    if (reader === undefined) {
      const shown = shownSentence(name.slice(0, MAX_NAME_SHOWN).toWellFormed());
      return refused(
        `The first line takes ${RANGE_NAMES.slice(0, -1).join(", ")} and ${RANGE_NAMES.at(-1)}, and not ${shown}`,
      );
    }
    if (values.has(name)) return refused(`The first line states ${name} twice`);
    const value = reader.read(written);
    if (value === undefined) return refused(reader.nearly?.(written) ?? `${name} ${reader.takes}`);
    if (Array.isArray(value) && new Set(written.split(",")).size < value.length) {
      return refused(`${name} names one twice: write each once`);
    }
    values.set(name, value);
  }
  if (values.has("since") && values.has("from")) return refused(TWO_STARTS);
  return Object.fromEntries(values) as RangeLine;
}
