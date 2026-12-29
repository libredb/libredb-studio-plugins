/**
 * The shapes of the server's answers: a list of rows under named columns, a word for a statement that has none, or an
 * error. An error may come with the status 200, and it may come behind rows; the end of such an answer is read by a
 * rule of its own (`errorAtEnd`).
 */
import type { Answer, Send } from "./client";
import { notQuestdb, QuestdbError } from "./errors";

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The member `name` of a value's own, or undefined. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The most values and lists a text may hold that is parsed at once: each takes many times its text in memory. */
const MAX_PARTS = 2_000_000;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values at once, the most this package reads.`;

/** The JSON of `text`, refused where it holds more values and lists than are read at once. */
export function parsed(text: string): unknown {
  let parts = 0;
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    // A comma, an opening bracket or an opening brace.
    if (unit === 0x2c || unit === 0x5b || unit === 0x7b) parts += 1;
  }
  if (parts > MAX_PARTS) throw new QuestdbError("byte-budget-refusal", TOO_MANY_PARTS);
  return JSON.parse(text) as unknown;
}

/** `parsed`, or undefined for a text that is no JSON. */
export function jsonOf(text: string): unknown {
  try {
    return parsed(text);
  } catch (error) {
    if (error instanceof QuestdbError) throw error;
    return undefined;
  }
}

/** A number the server wrote as one or as a text of digits, where it is exact as a number. */
export function figureOf(value: unknown): number | undefined {
  const figure = typeof value === "string" && /^-?\d{1,19}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(figure) ? (figure as number) : undefined;
}

/** What the server says was wrong, and where in the text it was sent. */
export interface ServerError {
  readonly words: string;
  readonly at: number | undefined;
}

export function errorOf(body: unknown): ServerError | undefined {
  const words = memberOf(body, "error");
  return typeof words === "string" ? { words, at: figureOf(memberOf(body, "position")) } : undefined;
}

/** How much of an answer's end is kept to find an error in. */
export const TAIL_BYTES = 65_536;
const ERROR_AT_END = /\],"count":\d+,"error":("[^"\\]*(?:\\.[^"\\]*)*"), ?"errorPos":(\d+)\}\s*$/y;

/**
 * The error that ended an answer behind its first rows. A quote inside a cell is escaped, so no value of a table looks
 * like the text this looks for.
 */
export function errorAtEnd(tail: string): ServerError | undefined {
  ERROR_AT_END.lastIndex = Math.max(0, tail.lastIndexOf('],"count":'));
  const found = ERROR_AT_END.exec(tail);
  if (found === null) return undefined;
  try {
    return { words: JSON.parse(found[1] as string) as string, at: figureOf(found[2]) };
  } catch {
    return undefined;
  }
}

/** A column as the head of an answer names it. */
export interface HeadColumn {
  readonly name: string;
  readonly type: string;
  /** Of an array, the type of its elements and how many dimensions it has. */
  readonly elemType?: unknown;
  readonly dim?: unknown;
}

const isHeadColumn = (value: unknown): value is JsonObject & HeadColumn =>
  isObject(value) && typeof value.name === "string" && typeof value.type === "string";

/** The columns of an answer, or undefined where it states none. */
export function headColumns(body: unknown): readonly HeadColumn[] | undefined {
  const columns = memberOf(body, "columns");
  return Array.isArray(columns) && columns.every(isHeadColumn) ? columns : undefined;
}

/** The rows of a whole answer, each cell under the name of its column. */
export function rowsOf({ body }: Pick<Answer, "body">): readonly JsonObject[] {
  const [columns, rows] = [headColumns(body), memberOf(body, "dataset")];
  if (columns === undefined || !Array.isArray(rows)) throw notQuestdb();
  return rows.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns.length) throw notQuestdb();
    return Object.fromEntries(columns.map(({ name }, at) => [name, row[at] as unknown]));
  });
}

/** What a statement of the package's own answers. */
export async function ask(send: Send, sql: string): Promise<readonly JsonObject[]> {
  return rowsOf(await send({ route: "exec", sql }));
}
