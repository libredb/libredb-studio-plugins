/**
 * A JSON text as the package reads it, an answer of the server or the editor's own: what it may cost before it is
 * parsed, and a parse that keeps every digit.
 *
 * Its bytes are bounded as they stream; the scan counts what those bytes turn into, since a parse of millions of small
 * values holds the process's one thread and takes many times the text's size in memory, and one of thousands of levels
 * ends the runtime's parse with a stack overflow.
 *
 * `JSON.parse` rounds a 64-bit integer without a word, so a number a double would change is kept as the runtime's raw
 * JSON text, which `JSON.stringify` writes back unchanged.
 */
import { doubleKeepsDigits } from "@libredb/provider-sdk/values";

/** The most values, members and lists together, one text may hold. */
export const MAX_PARTS = 1_000_000;

/** The deepest nesting of an answer. */
export const MAX_DEPTH = 32;

/** A number as its literal. */
export interface RawNumber {
  readonly rawJSON: string;
}

/** The members of the runtime's `JSON` that the TypeScript library does not declare yet. */
const EXACT = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  isRawJSON(value: unknown): value is RawNumber;
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { readonly source?: string }) => unknown,
  ): unknown;
};

export const isRawNumber = (value: unknown): value is RawNumber => EXACT.isRawJSON(value);

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a kept number is not, though JavaScript holds it as one. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The member `name` of `value` where it has one of its own. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

const QUOTE = 0x22;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;

const opens = (code: number) => code === 0x5b || code === 0x7b;
const closes = (code: number) => code === 0x5d || code === 0x7d;

/** Index just past the JSON string that starts at `start`, or the end of the text. */
function pastString(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end + 1;
  }
  return text.length;
}

export interface Scanned {
  /** What of the text is over its bound, or undefined where it may be parsed. */
  readonly over: "parts" | "depth" | undefined;
  /** Its values, members and lists together, up to the bound. */
  readonly parts: number;
}

export function scan(text: string, maxDepth = MAX_DEPTH): Scanned {
  let parts = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) index = pastString(text, index) - 1;
    else if (closes(code)) depth -= 1;
    else if (code === COMMA || opens(code)) {
      parts += 1;
      if (parts > MAX_PARTS) return { over: "parts", parts };
      if (opens(code) && (depth += 1) > maxDepth) return { over: "depth", parts };
    }
  }
  return { over: undefined, parts };
}

const INTEGER = /^-?\d+$/;

/** Whether a JavaScript number holds `literal`; an integer past 2^53 is never one, though some would survive. */
function numberHolds(literal: string): boolean {
  return INTEGER.test(literal) ? Number.isSafeInteger(Number(literal)) : doubleKeepsDigits(literal);
}

/** The parse of `text`, each number a double would change as a `RawNumber`. Throws as `JSON.parse` does. */
export function parseExact(text: string): unknown {
  return EXACT.parse(text, (_key, value, { source }) =>
    typeof value === "number" && source !== undefined && !numberHolds(source) ? EXACT.rawJSON(source) : value,
  );
}

/** A figure of an answer as a JavaScript number, or undefined where it is none. */
export function figureOf(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? Number(value.rawJSON) : undefined;
}

export const ONE = BigInt(1);
const DIGITS = /^\d+$/;

/** A number of an answer with every digit it has, or undefined where it is no whole one from 0 on. */
export function wholeOf(value: unknown): bigint | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  return isRawNumber(value) && DIGITS.test(value.rawJSON) ? BigInt(value.rawJSON) : undefined;
}

export const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
