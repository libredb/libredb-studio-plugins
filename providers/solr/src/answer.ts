/**
 * An answer's text as the package reads it: what it may cost before it is parsed, and a parse that keeps every digit.
 *
 * Its bytes are bounded as they stream; `refusesParse` counts what those bytes turn into, since a parse of millions of
 * small values holds the process's one thread and takes many times the text's size in memory. `JSON.parse` rounds a
 * 64-bit integer without a word, so a number a double would change is kept as the runtime's raw JSON text, which
 * `JSON.stringify` writes back unchanged.
 */
import { isRawNumber, jsonSize, type JsonSize, parseExact, type RawNumber } from "@libredb/provider-sdk/values";

export { isRawNumber, parseExact };

/** The most values, members and lists together, one answer may hold. */
export const ANSWER_MAX_PARTS = 1_000_000;

/** The deepest nesting read. */
export const ANSWER_MAX_DEPTH = 64;

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a kept number is not, though JavaScript holds it as one. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** Why the JSON `text` is not parsed: it holds too many parts, or is nested too deep; null where it may be parsed. */
export function refusesParse(text: string): JsonSize["over"] | null {
  return jsonSize(text, { parts: ANSWER_MAX_PARTS, depth: ANSWER_MAX_DEPTH }).over ?? null;
}

/** The members of the runtime's `JSON` that the TypeScript library does not declare yet. */
const EXACT = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { readonly source?: string }) => unknown,
  ): unknown;
};

/** The parse of `text`, every number as the literal that was written. */
export function parseLiteral(text: string): unknown {
  return EXACT.parse(text, (_key, value, { source }) =>
    typeof value === "number" && source !== undefined ? EXACT.rawJSON(source) : value,
  );
}

/** A figure of an answer as a JavaScript number, or undefined where it is none. */
export function figureOf(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? Number(value.rawJSON) : undefined;
}
