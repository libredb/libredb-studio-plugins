/**
 * The forms of the server's answers. An answer arrives whole, since Harper sends one list and has no cursor, and what
 * is parsed of it is counted before: a parse takes many times the text's size in memory. The rows of a SELECT are cut
 * out of its text here and parsed one by one (rows.ts).
 */
import { doubleKeepsDigits, parseChangesNumber } from "@libredb/provider-sdk/values";
import { HarperError, notHarper, unsettled } from "./errors";

/** `JSON.rawJSON`, which Node.js 24 and Bun have and TypeScript's library does not name. */
const { rawJSON } = JSON as unknown as { readonly rawJSON: (digits: string) => unknown };

/** A number of an answer that JavaScript's own numbers do not hold, as its digits. */
export class ExactNumber {
  constructor(readonly digits: string) {}

  /** The number as the server wrote it, where an answer is shown as its JSON. */
  toJSON(): unknown {
    return rawJSON(this.digits);
  }
}

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof ExactNumber);
}

/** The value at the end of `path`, or undefined where a member on the way is missing. */
export function memberAt(value: unknown, ...path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (held, name) => (isObject(held) && Object.hasOwn(held, name) ? held[name] : undefined),
    value,
  );
}

/** The most lists and objects one answer may hold, a row being one, and the most values. */
const MAX_LISTS = 500_000;
const MAX_VALUES = 2_000_000;
/** The deepest level that is read. */
const MAX_DEPTH = 64;

const TOO_MANY = `The answer holds more than ${MAX_LISTS.toLocaleString("en-US")} rows and objects or ${MAX_VALUES.toLocaleString("en-US")} values, the most one request may take. Ask for fewer rows or columns.`;
const TOO_DEEP = `A value of the answer holds objects more than ${MAX_DEPTH} levels deep, the most this package reads. Name the columns to read.`;

const [QUOTE, COMMA, BACKSLASH] = [0x22, 0x2c, 0x5c];
/** How the server writes bytes: an object with their numbers. */
const BYTES_BEGIN = '{"type":"Buffer","data":[';

/** The index of the quote that ends the JSON string which starts at `start`, or the end of the text. */
function stringEnd(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end;
  }
  return text.length;
}

/** The index of the last number of the bytes whose list begins behind `start`. */
function bytesEnd(text: string, start: number): number {
  let at = start;
  for (let unit = text.charCodeAt(at); unit === COMMA || (unit >= 0x30 && unit <= 0x39); unit = text.charCodeAt(at)) {
    at += 1;
  }
  return at - 1;
}

/** Whether a value's text is one of bytes. */
export const areBytes = (text: string): boolean =>
  text.startsWith(BYTES_BEGIN) && text.slice(bytesEnd(text, BYTES_BEGIN.length) + 1) === "]}";

/**
 * The texts of the elements of the list, or of the members of the object, that `text` is, or undefined for a text that
 * does not end as one. Whether each is JSON is for whoever parses it.
 */
export function partsOf(text: string): readonly string[] | undefined {
  const parts: string[] = [];
  let [depth, from] = [0, 0];
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit === QUOTE) at = stringEnd(text, at);
    else if (unit === 0x5b || unit === 0x7b) {
      depth += 1;
      if (depth === 1) from = at + 1;
    } else if ((unit === COMMA && depth === 1) || unit === 0x5d || unit === 0x7d) {
      if (unit !== COMMA) depth -= 1;
      if (depth > Number(unit === COMMA)) continue;
      const part = text.slice(from, at).trim();
      if (unit === COMMA || parts.length > 0 || part !== "") parts.push(part);
      if (parts.length > MAX_LISTS) throw unsettled("byte-budget-refusal", TOO_MANY);
      if (unit !== COMMA) return text.slice(at + 1).trim() === "" ? parts : undefined;
      from = at + 1;
    }
  }
  return undefined;
}

/** The name and the text of the value of a member of an object. */
export function memberIn(part: string): readonly [name: unknown, value: string] {
  const colon = part.indexOf(":", stringEnd(part, 0));
  return [jsonOf(part.slice(0, colon)), part.slice(colon + 1).trim()];
}

/** @throws The refusal of a text that would cost too much to parse. The numbers of bytes are bounded by the text. */
function refuseCostly(text: string): void {
  let [lists, values, depth] = [0, 0, 0];
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit === QUOTE) at = stringEnd(text, at);
    else if (unit === COMMA) values += 1;
    else if (unit === 0x5b || unit === 0x7b) {
      lists += 1;
      if (unit === 0x7b && text.startsWith(BYTES_BEGIN, at)) {
        at = bytesEnd(text, at + BYTES_BEGIN.length);
        // The list of the bytes is open too.
        depth += 1;
      }
      depth += 1;
      if (depth > MAX_DEPTH) throw unsettled("database", TOO_DEEP);
    } else if (unit === 0x5d || unit === 0x7d) depth -= 1;
    if (lists > MAX_LISTS || values > MAX_VALUES) throw unsettled("byte-budget-refusal", TOO_MANY);
  }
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
    if (error instanceof HarperError) throw error;
    return undefined;
  }
}

export const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A figure of the server's: a count or a size. */
export const figureOf = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

/** An answer that is one object. */
export function objectIn(body: unknown): JsonObject {
  if (!isObject(body)) throw notHarper();
  return body;
}
