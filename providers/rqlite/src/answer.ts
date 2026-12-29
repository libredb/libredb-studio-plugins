/**
 * The forms of the server's answers. An answer is read whole, since rqlite has no cursor, and what it holds is counted
 * before it is parsed: a parse takes many times the text's size in memory.
 */
import { doubleKeepsDigits, parseChangesNumber } from "@libredb/provider-sdk/values";
import type { Send } from "./client";
import { notRqlite, RqliteError, unsettled } from "./errors";
import { statementOf } from "./texts";

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value at the end of `path`, or undefined where a member on the way is missing. */
export function memberAt(value: unknown, ...path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (held, name) => (isObject(held) && Object.hasOwn(held, name) ? held[name] : undefined),
    value,
  );
}

/** The most lists and objects one answer may hold, a row being one, and the most values, each byte of a blob one of them. */
const MAX_LISTS = 500_000;
const MAX_VALUES = 2_000_000;
/** The deepest level that is read. */
const MAX_DEPTH = 32;

const ASK_FOR_FEWER = "Ask for fewer rows or columns.";
const TOO_MANY = `The answer holds more than ${MAX_LISTS.toLocaleString("en-US")} rows or ${MAX_VALUES.toLocaleString("en-US")} values, each byte of a blob one of them, the most one request may take. ${ASK_FOR_FEWER}`;

/** The most columns SQLite can be built to answer. */
const MAX_COLUMNS = 32_767;

const [QUOTE, COMMA, BACKSLASH] = [0x22, 0x2c, 0x5c];

/** The index of the quote that ends the JSON string which starts at `start`, or the end of the text. */
function stringEnd(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end;
  }
  return text.length;
}

/** @throws The refusal of a text that would cost too much to parse. */
function refuseCostly(text: string): void {
  let [lists, values, depth] = [0, 0, 0];
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit === QUOTE) at = stringEnd(text, at);
    else if (unit === COMMA) values += 1;
    else if (unit === 0x5b || unit === 0x7b) {
      lists += 1;
      depth += 1;
      if (depth > MAX_DEPTH) throw notRqlite();
    } else if (unit === 0x5d || unit === 0x7d) depth -= 1;
    if (lists > MAX_LISTS || values > MAX_VALUES) throw unsettled("byte-budget-refusal", TOO_MANY);
  }
}

/** A number of an answer that JavaScript's own numbers do not hold, as its digits. */
export class ExactNumber {
  constructor(readonly digits: string) {}
}

/** `JSON.parse` with the text of each value, which Node.js 24 and Bun give and TypeScript's library does not name. */
const parseWithSource = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context: { readonly source?: string }) => unknown,
) => unknown;

/** The JSON of `text`, no digit of it lost, or undefined for a text that is none. */
export function jsonOf(text: string): unknown {
  refuseCostly(text);
  try {
    if (!parseChangesNumber(text)) return JSON.parse(text) as unknown;
    return parseWithSource(text, (_key, value, { source }) =>
      typeof value === "number" && source !== undefined && !doubleKeepsDigits(source) ? new ExactNumber(source) : value,
    );
  } catch (error) {
    if (error instanceof RqliteError) throw error;
    return undefined;
  }
}

/** What one statement came to: rows under columns, a change without rows, or SQLite's refusal. */
export type Outcome =
  | {
      readonly columns: readonly string[];
      /** The declared type of each column, or for an expression the type of its first value. */
      readonly types: readonly string[];
      readonly values: readonly (readonly unknown[])[];
    }
  | { readonly changed: number }
  | { readonly refusal: RqliteError };

const areTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

function outcomeOf(result: unknown, refused: (words: string) => RqliteError): Outcome {
  if (!isObject(result)) throw notRqlite();
  const { error, columns, types, values = [], rows_affected: changed = 0 } = result;
  if (typeof error === "string") return { refusal: refused(error) };
  if (error !== undefined) throw notRqlite();
  if (columns === undefined) {
    const known = Object.keys(result).every((name) => /^(?:rows_affected|last_insert_id|time)$/.test(name));
    if (!known || !Number.isSafeInteger(changed)) throw notRqlite();
    return { changed: changed as number };
  }
  if (
    !areTexts(columns) ||
    !areTexts(types) ||
    types.length !== columns.length ||
    columns.length > MAX_COLUMNS ||
    !Array.isArray(values)
  ) {
    throw notRqlite();
  }
  if (!values.every((row) => Array.isArray(row) && row.length === columns.length)) throw notRqlite();
  return { columns, types, values: values as readonly (readonly unknown[])[] };
}

/** What each of the `count` statements of a request came to, SQLite's words of a refusal made one by `refused`. */
export function outcomesOf(body: unknown, count: number, refused: (words: string) => RqliteError): readonly Outcome[] {
  const results = memberAt(body, "results");
  if (!Array.isArray(results) || results.length !== count) throw notRqlite();
  return results.map((result) => outcomeOf(result, refused));
}

/** The rows of a read of the package's own under the `asked` columns, each cell under the name of its column. */
export function rowsOf(outcome: Outcome | undefined, asked: readonly string[]): readonly JsonObject[] {
  if (outcome === undefined) throw notRqlite();
  if ("refusal" in outcome) throw outcome.refusal;
  if (!("columns" in outcome)) throw notRqlite();
  const { columns, values } = outcome;
  if (columns.length !== asked.length || columns.some((name, at) => name !== asked[at])) throw notRqlite();
  return values.map((row) => Object.fromEntries(columns.map((name, at) => [name, row[at]])));
}

export const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A figure of the server's that JavaScript holds exactly. */
export const figureOf = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) ? (value as number) : undefined;

/** A figure the server always has. */
export function figureIn(value: unknown): number {
  const figure = figureOf(value);
  if (figure === undefined) throw notRqlite();
  return figure;
}

/** What one read of the package's own answers under the `asked` columns. */
export async function ask(send: Send, sql: string, ...asked: readonly string[]): Promise<readonly JsonObject[]> {
  return rowsOf((await send({ route: "read", statements: [statementOf(sql)] })).outcomes[0], asked);
}

/** The one row of a read that always has one. */
export async function askOne(send: Send, sql: string, ...asked: readonly string[]): Promise<JsonObject> {
  const [row, ...more] = await ask(send, sql, ...asked);
  if (row === undefined || more.length > 0) throw notRqlite();
  return row;
}
