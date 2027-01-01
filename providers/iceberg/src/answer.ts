/**
 * A JSON text of the server as the package reads it: what it may cost before it is parsed, and a parse that keeps every
 * digit. Its bytes are bounded as they stream; what is counted here is what those bytes turn into, since a parse of
 * millions of small values holds the process's one thread and takes many times the text's size in memory.
 *
 * A snapshot's id is a 64-bit number, which `JSON.parse` rounds without a word, so a number a double would change is
 * kept as its digits.
 */
import { isRawNumber, type JsonSize, jsonSize } from "@libredb/provider-sdk/values";

/** The most values, members and lists together, one answer may hold. */
export const MAX_PARTS = 1_000_000;
/** The deepest nesting of an answer: a column's type nests as deep as its table's maker wished. */
export const MAX_DEPTH = 128;

export const sizeOf = (text: string): JsonSize => jsonSize(text, { parts: MAX_PARTS, depth: MAX_DEPTH });

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a number kept as its digits is not. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The member `name` of `value` where it has one of its own. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}
