/**
 * An answer's JSON as the package reads it: what it may cost before it is parsed, and a parse that keeps every digit.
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

/** The members of the list `name` of `value`, or none where it has no such list. */
export function listOf(value: unknown, name: string): readonly unknown[] {
  const member = memberOf(value, name);
  return Array.isArray(member) ? member : [];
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
export function parseWritten(text: string): unknown {
  return EXACT.parse(text, (_name, value, { source }) =>
    typeof value === "number" && source !== undefined && String(value) !== source ? EXACT.rawJSON(source) : value,
  );
}

/** A figure of an answer as a JavaScript number, or undefined where it is none. */
export function figureOf(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return isRawNumber(value) ? Number(value.rawJSON) : undefined;
}
