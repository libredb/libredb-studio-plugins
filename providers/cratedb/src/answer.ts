/**
 * The shapes of the server's answers. A statement answers named columns, a number for the type of each, and rows; one
 * without a result has no column, one empty row and the number of rows it changed. An error has a code and words.
 */
import { isRawNumber, jsonSize, parseExact } from "@libredb/provider-sdk/values";
import type { Answer, CratedbRequest, Send } from "./client";
import { ROWS_DEPTH, withDeepAsText } from "./deep";
import { CratedbError, notCratedb } from "./errors";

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
const BOUNDS = Object.freeze({ parts: 2_000_000, depth: 2_000 });
const TOO_MANY_PARTS = `The answer holds more than ${BOUNDS.parts.toLocaleString("en-US")} values at once, the most this package reads.`;
const TOO_DEEP = `A value of the answer is nested more than ${BOUNDS.depth.toLocaleString("en-US")} levels deep, the most this package reads.`;

/** The JSON of `text` with every digit of its numbers, refused where it holds more than is read at once. */
function parsed(text: string): unknown {
  const { over } = jsonSize(text, BOUNDS);
  if (over !== undefined) throw new CratedbError("byte-budget-refusal", over === "depth" ? TOO_DEEP : TOO_MANY_PARTS);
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
    if (error instanceof CratedbError) throw error;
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
  const error = memberOf(body, "error");
  const [code, words] = [figureOf(memberOf(error, "code")), memberOf(error, "message")];
  return code !== undefined && typeof words === "string" ? { code, words } : undefined;
}

/** A column as the head of an answer names it. */
export interface HeadColumn {
  readonly name: string;
  /** The server's number for the type, or for a list `[100, type of its items]`. */
  readonly type: unknown;
}

/** The columns of an answer, or undefined where it states none as CrateDB does. */
export function headColumns(body: unknown): readonly HeadColumn[] | undefined {
  const [names, types] = [memberOf(body, "cols"), memberOf(body, "col_types")];
  if (!Array.isArray(names) || !Array.isArray(types) || names.length !== types.length) return undefined;
  if (!names.every((name: unknown) => typeof name === "string")) return undefined;
  return names.map((name: string, at) => ({ name, type: types[at] as unknown }));
}

/** The rows of a whole answer, each cell as it came under the name of its column. */
function rowsOf({ body }: Pick<Answer, "body">): readonly JsonObject[] {
  const [columns, rows] = [headColumns(body), memberOf(body, "rows")];
  if (columns === undefined || columns.length === 0 || !Array.isArray(rows)) throw notCratedb();
  return rows.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns.length) throw notCratedb();
    return Object.fromEntries(columns.map(({ name }, at) => [name, row[at] as unknown]));
  });
}

/** What a statement of the package's own answers. */
export async function ask(send: Send, sql: string, args?: CratedbRequest["args"]): Promise<readonly JsonObject[]> {
  return rowsOf(await send({ sql, ...(args === undefined ? {} : { args }) }));
}
