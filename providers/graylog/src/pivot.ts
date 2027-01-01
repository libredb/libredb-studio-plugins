/**
 * Figures over groups and steps as the server answers them: one row for each group, for each step of it where there
 * are steps, with its values by the ids they were asked for under.
 *
 * The number of messages is asked for beside the figures, since it orders the groups, and so is the number of values
 * of each field a figure is over: a figure over none has a value all the same, which one is a matter of the version,
 * and is shown as absent.
 */
import { type JsonObject, listOf, objectsOf } from "./answer";
import { GraylogError, notGraylog } from "./errors";
import type { Figure } from "./figures";
import { countOf, type Series } from "./search";

/** The id of the number of messages, and the mark of a field's number of values; no figure begins with it. */
const COUNT = "#";
/**
 * The figures that are read as they come: a number of values is 0 over none, and the server leaves the latest value out
 * there. It also shows the latest value of a field of texts, and counts no values of one.
 */
const NEEDS_NO_COMPANION: readonly string[] = ["count", "card", "latest"];
/** What the server writes between two values, and splits a value at that holds it. */
const SEPARATOR = "\u2e31";
/** What the server writes for a field a message does not have. */
const EMPTY = "(Empty Value)";

const SPLIT_VALUE =
  "A value of these fields holds the sign U+2E31, by which Graylog separates groups, so the groups cannot be told apart. Group by one field at a time.";

/**
 * The most values one answer is asked for. The server holds an answer for five minutes and longer, in many times the
 * memory its text takes.
 */
const MOST_VALUES = 32_000;
/** The rows, of groups or of groups and steps together, an answer is sized for where its values let it. */
export const MOST_ROWS = 10_000;

/** The most rows an answer with `series` in each may have. */
export const mostRowsWith = ({ length }: readonly Series[]): number => Math.floor(MOST_VALUES / length);

type Single = string | number | boolean;
/** A list is the latest value of a field that holds several. */
export type Cell = Single | readonly Single[] | undefined;

export interface PivotRow {
  /** The value of each field, as a text. */
  readonly key: readonly string[];
  /** The step's own text, where there are steps. */
  readonly step: string | undefined;
  readonly count: number;
  /** The value of each figure, undefined for one over a field no message here has. */
  readonly figures: readonly Cell[];
}

/** The fields whose number of values is asked for, each once. */
const companionsOf = (metrics: readonly Figure[]): readonly string[] => [
  ...new Set(
    metrics.flatMap(({ type, field }) => (field === undefined || NEEDS_NO_COMPANION.includes(type) ? [] : [field])),
  ),
];

/** What the server is asked for: the messages, the figures, and the values beside them. */
export function seriesOf(metrics: readonly Figure[]): readonly Series[] {
  return [
    { id: COUNT, type: "count" },
    ...metrics.flatMap(({ text, type, field, percentile }) =>
      field === undefined ? [] : [{ id: text, type, field, ...(percentile === undefined ? {} : { percentile }) }],
    ),
    ...companionsOf(metrics).map((field, at) => ({ id: `${COUNT}${at}`, type: "count", field })),
  ];
}

const isSingle = (value: unknown): value is Single =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

function cellOf(value: unknown): Cell {
  if (value === undefined || value === null) return undefined;
  if (isSingle(value) || (Array.isArray(value) && value.every(isSingle))) return value;
  throw notGraylog();
}

/** The values of a row by the id of their series. */
function valuesOf({ values }: JsonObject): ReadonlyMap<unknown, unknown> {
  return new Map(objectsOf(values).map(({ key, value }) => [listOf(key)[0], value]));
}

/** The value of each of `fields` from the texts of a row. */
function keyOf(texts: readonly string[], fields: readonly string[]): readonly string[] {
  if (texts.length === fields.length) return texts;
  if (texts.length < fields.length || fields.length === 0) throw notGraylog();
  if (fields.length > 1) throw new GraylogError("database", SPLIT_VALUE);
  return [texts.join(SEPARATOR)];
}

/** The rows of a pivot over `fields`, and over steps where `stepped`. */
export function readPivot(
  result: JsonObject,
  fields: readonly string[],
  metrics: readonly Figure[],
  stepped: boolean,
): readonly PivotRow[] {
  if (result.type !== "pivot") throw notGraylog();
  const companions = companionsOf(metrics);
  return objectsOf(result.rows)
    .filter(({ source }) => source === "leaf")
    .map((row) => {
      const texts = listOf(row.key);
      if (!texts.every((text) => typeof text === "string")) throw notGraylog();
      const step = stepped ? texts.at(-1) : undefined;
      if (stepped && step === undefined) throw notGraylog();
      const values = valuesOf(row);
      const count = countOf(values.get(COUNT));
      const empty = new Set(companions.filter((_, at) => countOf(values.get(`${COUNT}${at}`)) === 0));
      return {
        key: keyOf(stepped ? texts.slice(0, -1) : texts, fields),
        step,
        count,
        figures: metrics.map(({ text, type, field }) => {
          if (field === undefined) return count;
          return empty.has(field) && !NEEDS_NO_COMPANION.includes(type) ? undefined : cellOf(values.get(text));
        }),
      };
    });
}

/** A group as one text, equal for equal ones alone. */
export const nameOfKey = (key: readonly string[]): string => JSON.stringify(key);

/** Whether a group is of the messages that have none of the fields, which the server answers beside its limit. */
export const isWithoutValue = (key: readonly string[]): boolean =>
  key.length > 0 && key.every((text) => text === EMPTY);

/**
 * The keys as cells. The server's own text for a field that is not there becomes an absent cell, unless another group
 * has the very same key: then one of them holds that text as a value, and which one is not told.
 */
export function cellsOfKeys(keys: readonly (readonly string[])[]): readonly (readonly Cell[])[] {
  const times = new Map<string, number>();
  for (const key of keys) times.set(nameOfKey(key), (times.get(nameOfKey(key)) ?? 0) + 1);
  const texts = keys.map((key) =>
    times.get(nameOfKey(key)) === 1 ? key.map((text) => (text === EMPTY ? undefined : text)) : key,
  );
  // A field of numbers comes as texts, and is one of numbers where each of them is written back the same.
  const isNumber = (keys[0] ?? []).map((_, at) =>
    texts.every((key) => {
      const text = key[at];
      return text === undefined || (Number.isFinite(Number(text)) && String(Number(text)) === text);
    }),
  );
  return texts.map((key) => key.map((text, at) => (text !== undefined && isNumber[at] ? Number(text) : text)));
}
