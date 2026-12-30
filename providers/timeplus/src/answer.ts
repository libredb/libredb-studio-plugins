/**
 * The shape of the server's answers: JSON with a head of columns, a list of rows, and what it says behind them. An
 * error is a plain text with a number before the first row, and a member of the same JSON after it.
 */
import type { Answer, Send } from "./client";
import { notProton, TimeplusError } from "./errors";
import { jsonSize } from "@libredb/provider-sdk/values";

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The member `name` of a value's own, or undefined. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The most values and lists a text may hold that is parsed at once: each takes many times its text in memory. */
const BOUNDS = Object.freeze({ parts: 2_000_000, depth: 1_000 });
const TOO_MANY_PARTS = `The answer holds more than ${BOUNDS.parts.toLocaleString("en-US")} values at once, or lists nested deeper than this package reads.`;

/** The JSON of `text`, read with `parse`, refused where it holds more values and lists than are read at once. */
export function parsed(text: string, parse: (text: string) => unknown = JSON.parse): unknown {
  if (jsonSize(text, BOUNDS).over !== undefined) throw new TimeplusError("byte-budget-refusal", TOO_MANY_PARTS);
  return parse(text);
}

/** `parsed`, or undefined for a text that is no JSON. */
export function jsonOf(text: string, parse?: (text: string) => unknown): unknown {
  try {
    return parsed(text, parse);
  } catch (error) {
    if (error instanceof TimeplusError) throw error;
    return undefined;
  }
}

/** A number the server wrote as one or as a text of digits, where it is exact as a number. */
export function figureOf(value: unknown): number | undefined {
  const figure = typeof value === "string" && /^-?\d{1,19}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(figure) ? (figure as number) : undefined;
}

/** A column as the head of an answer names it. */
export interface HeadColumn {
  readonly name: string;
  readonly type: string;
}

const isHeadColumn = (value: unknown): value is HeadColumn =>
  isObject(value) && typeof value.name === "string" && typeof value.type === "string";

/** The columns of an answer, or undefined where it states none. */
export function headColumns(body: unknown): readonly HeadColumn[] | undefined {
  const columns = memberOf(body, "meta");
  return Array.isArray(columns) && columns.every(isHeadColumn) ? columns : undefined;
}

/** What the server wrote of an error behind the rows, as it words one. */
export function exceptionOf(body: unknown): string | undefined {
  const words = memberOf(body, "exception");
  return typeof words === "string" ? words : undefined;
}

/** The rows of a whole answer, each cell under the name of its column. */
export function rowsOf({ body }: Pick<Answer, "body">): readonly JsonObject[] {
  const [columns, rows] = [headColumns(body), memberOf(body, "data")];
  if (columns === undefined || !Array.isArray(rows)) throw notProton();
  return rows.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns.length) throw notProton();
    return Object.fromEntries(columns.map(({ name }, at) => [name, row[at] as unknown]));
  });
}

/** What a statement of the package's own answers. */
export async function ask(send: Send, sql: string): Promise<readonly JsonObject[]> {
  return rowsOf(await send({ sql }));
}
