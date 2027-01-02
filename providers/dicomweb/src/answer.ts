/**
 * An answer's JSON as the package reads it: what it may cost before it is parsed, and a parse that keeps every digit
 * and every number that is not finite.
 *
 * Its bytes are bounded as they stream; the scan counts what those bytes turn into, since a parse of millions of small
 * values holds the process's one thread and takes many times the text's size in memory, and one of thousands of levels
 * ends the runtime's parse with a stack overflow.
 *
 * The digits of a measured value say how exactly it was measured, so `6.30` is not `6.3`. `JSON.parse` tells them
 * apart no longer, so a number that JavaScript would write in another way is kept as the runtime's raw JSON text, which
 * `JSON.stringify` writes back unchanged.
 */
import { isRawNumber, jsonSize, type JsonSize, type RawNumber } from "@libredb/provider-sdk/values";

export { isRawNumber };

/** The most values, members and lists together, one answer may hold. */
export const MAX_PARTS = 1_000_000;

/** The deepest nesting of an answer. */
export const MAX_DEPTH = 200;

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a kept number is not, though JavaScript holds it as one. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The member `name` of `value` where it has one of its own. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The member `name` of `value` where it is a text. */
export function textOf(value: unknown, name: string): string | undefined {
  const member = memberOf(value, name);
  return typeof member === "string" ? member : undefined;
}

export function scan(text: string): JsonSize {
  return jsonSize(text, { parts: MAX_PARTS, depth: MAX_DEPTH });
}

/** The members of the runtime's `JSON` that the TypeScript library does not declare yet. */
const EXACT = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { readonly source?: string }) => unknown,
  ): unknown;
};

/** The parse of `text`, each number JavaScript writes in another way as the literal that was sent. */
function parseExact(text: string): unknown {
  return EXACT.parse(text, (_name, value, { source }) =>
    typeof value === "number" && source !== undefined && String(value) !== source ? EXACT.rawJSON(source) : value,
  );
}

const NOT_FINITE = /-?Infinity|NaN/y;
const QUOTE = 34;
const BACKSLASH = 92;

/** Where the string that opens at `start` of `text` has ended, or the end of `text` for one without an end. */
function behindString(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at += 1) {
    const sign = text.charCodeAt(at);
    if (sign === BACKSLASH) at += 1;
    else if (sign === QUOTE) return at + 1;
  }
  return text.length;
}

/** `text` with the three words JSON has no number for in quotes, where they stand outside of a string. */
function withWordsQuoted(text: string): string {
  const parts: string[] = [];
  let [from, at] = [0, 0];
  while (at < text.length) {
    const sign = text[at];
    if (sign === '"') {
      at = behindString(text, at);
      continue;
    }
    NOT_FINITE.lastIndex = at;
    const [word] = (sign === "-" || sign === "I" || sign === "N" ? NOT_FINITE.exec(text) : null) ?? [];
    if (word === undefined) {
      at += 1;
      continue;
    }
    parts.push(text.slice(from, at), `"${word}"`);
    at += word.length;
    from = at;
  }
  return parts.join("") + text.slice(from);
}

/**
 * The JSON of `text`, or undefined where it is none. A number that is not finite has no form in JSON and may come as
 * the bare word all the same: it is read as that word.
 */
export function parseWritten(text: string): unknown {
  for (const write of [String, withWordsQuoted]) {
    try {
      return parseExact(write(text));
    } catch {
      // The next form is tried, and a text that has neither is no JSON, which the caller says by what it asked for.
    }
  }
  return undefined;
}

/** A figure of an answer as a JavaScript number, or undefined where it is none. */
export function figureOf(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? Number(value.rawJSON) : undefined;
}
