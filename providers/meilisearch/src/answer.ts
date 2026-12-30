/**
 * A JSON text as the package reads it, an answer of the server or the editor's own: what it may cost before it is
 * parsed, and a parse that keeps every digit.
 *
 * Its bytes are bounded as they stream; the scan counts what those bytes turn into, since a parse of millions of small
 * values holds the process's one thread and takes many times the text's size in memory, and one of thousands of levels
 * ends the runtime's parse with a stack overflow. Meilisearch 1.35.1 and 1.60.2 store a document of at most 127
 * levels.
 *
 * `JSON.parse` rounds a 64-bit integer without a word, so a number a double would change is kept as the runtime's raw
 * JSON text, which `JSON.stringify` writes back unchanged.
 */
import { isRawNumber, jsonSize, type JsonSize, parseExact, type RawNumber } from "@libredb/provider-sdk/values";

export { isRawNumber, parseExact };

/** The most values, members and lists together, one text may hold. */
export const MAX_PARTS = 1_000_000;

/** The deepest nesting of an answer. */
export const MAX_DEPTH = 128;

export type JsonObject = Readonly<Record<string, unknown>>;

/** Whether `value` is an object of JSON, which a kept number is not, though JavaScript holds it as one. */
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawNumber(value);

/** The member `name` of `value` where it has one of its own. */
export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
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
