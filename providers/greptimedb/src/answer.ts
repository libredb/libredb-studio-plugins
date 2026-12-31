/**
 * The shapes of the server's answers. One statement answers either records, which are named columns and rows, or the
 * number of rows it changed. An error has a code and words, and the status of its answer says so as well.
 */
import { isRawNumber, jsonSize, parseExact } from "@libredb/provider-sdk/values";
import type { Answer, Send } from "./client";
import { ROWS_DEPTH, withDeepAsText } from "./deep";
import { GreptimedbError, notGreptimedb } from "./errors";
import { convertersOf } from "./values";

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a number kept as its digits is not. */
function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);
}

/** The member `name` of a value's own, or undefined. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The most values a text may hold that is parsed at once, and how deep they may stand in each other. */
const BOUNDS = Object.freeze({ parts: 2_000_000, depth: 512 });
const TOO_MANY_PARTS = `The answer holds more than ${BOUNDS.parts.toLocaleString("en-US")} values at once, the most this package reads.`;
const TOO_DEEP = `A value of the answer is nested more than ${BOUNDS.depth} levels deep, the most this package reads.`;

/** The JSON of `text` with every digit of its numbers, refused where it holds more than is read at once. */
export function parsed(text: string): unknown {
  const { over } = jsonSize(text, BOUNDS);
  if (over !== undefined)
    throw new GreptimedbError("byte-budget-refusal", over === "depth" ? TOO_DEEP : TOO_MANY_PARTS);
  return parseExact(text);
}

/** `parsed` for the JSON of a list of rows, whose documents may be nested deeper than a cell can hold (deep.ts). */
export function parsedRows(rows: string, textPlaces: Set<number>): unknown {
  const { over } = jsonSize(rows, { ...BOUNDS, depth: ROWS_DEPTH });
  if (over === undefined) return parseExact(rows);
  return parsed(over === "depth" ? withDeepAsText(rows, textPlaces) : rows);
}

/** `parsed`, or undefined for a text that is no JSON. */
export function jsonOf(text: string): unknown {
  try {
    return parsed(text);
  } catch (error) {
    if (error instanceof GreptimedbError) throw error;
    return undefined;
  }
}

/** A number of the server's that is whole and exact as a number, or undefined. */
export function figureOf(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? (value as number) : undefined;
}

/** What the server says was wrong. */
export interface ServerError {
  readonly code: number;
  readonly words: string;
}

export function errorOf(body: unknown): ServerError | undefined {
  const [code, words] = [figureOf(memberOf(body, "code")), memberOf(body, "error")];
  return code !== undefined && typeof words === "string" ? { code, words } : undefined;
}

/** A column as the head of an answer names it. */
export interface HeadColumn {
  readonly name: string;
  readonly type: string;
}

/** The columns `records` begin with, or undefined where they state none. A statement such as `USE` has a list of none. */
export function headColumns(records: unknown): readonly HeadColumn[] | undefined {
  const columns = memberOf(memberOf(records, "schema"), "column_schemas");
  if (!Array.isArray(columns)) return undefined;
  const heads = columns.map((column: unknown) => ({
    name: memberOf(column, "name"),
    type: memberOf(column, "data_type"),
  }));
  const isHead = (head: { name: unknown; type: unknown }): head is HeadColumn =>
    typeof head.name === "string" && typeof head.type === "string";
  return heads.every(isHead) ? heads : undefined;
}

/** What one statement came to: the one entry of `output`, or undefined for an answer of another form. */
export function outputOf(body: unknown): { readonly records: unknown } | { readonly affected: number } | undefined {
  const output = memberOf(body, "output");
  if (!Array.isArray(output) || output.length !== 1) return undefined;
  const [entry] = output as readonly unknown[];
  const affected = figureOf(memberOf(entry, "affectedrows"));
  if (affected !== undefined && affected >= 0) return { affected };
  const records = memberOf(entry, "records");
  return records === undefined ? undefined : { records };
}

/** The columns of a whole answer and its rows, each cell as the package shows it. */
export function tableOf({ body }: Pick<Answer, "body">): {
  readonly columns: readonly HeadColumn[];
  readonly rows: readonly (readonly unknown[])[];
} {
  const output = outputOf(body);
  const records = output !== undefined && "records" in output ? output.records : undefined;
  const [columns, rows] = [headColumns(records), memberOf(records, "rows")];
  if (columns === undefined || !Array.isArray(rows) || memberOf(records, "total_rows") !== rows.length) {
    throw notGreptimedb();
  }
  const convert = convertersOf(columns);
  return {
    columns,
    rows: rows.map((row: unknown) => {
      if (!Array.isArray(row) || row.length !== columns.length) throw notGreptimedb();
      return convert.map((each, at) => each(row[at]));
    }),
  };
}

/** What a statement of the package's own answers, each cell under the name of its column. */
export async function ask(send: Send, sql: string): Promise<readonly JsonObject[]> {
  const { columns, rows } = tableOf(await send({ sql }));
  return rows.map((row) => Object.fromEntries(columns.map(({ name }, at) => [name, row[at]])));
}
