/**
 * An answer's text as the package reads it: what it may cost before it is parsed. Its bytes are bounded as they
 * stream; `refusesParse` counts what those bytes turn into, since a parse of millions of small values holds the
 * process's one thread and takes many times the text's size in memory. Every time and value of the server that matters
 * is a text, so `JSON.parse` loses no digit of them.
 */
import { jsonSize, type JsonSize } from "@libredb/provider-sdk/values";
import { notLoki } from "./errors";

/** The most values, members and lists together, one answer may hold. */
export const ANSWER_MAX_PARTS = 1_000_000;

/** The deepest nesting read. */
export const ANSWER_MAX_DEPTH = 32;

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why the JSON `text` is not parsed: it holds too many parts, or is nested too deep; null where it may be parsed. */
export function refusesParse(text: string): JsonSize["over"] | null {
  return jsonSize(text, { parts: ANSWER_MAX_PARTS, depth: ANSWER_MAX_DEPTH }).over ?? null;
}

/** The list the server means: it leaves an empty one out, or writes null for it. */
export function listOf(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw notLoki();
  return value;
}

export function objectsOf(value: unknown): readonly JsonObject[] {
  const list = listOf(value);
  if (!list.every(isObject)) throw notLoki();
  return list;
}

export function textsOf(value: unknown): readonly string[] {
  const list = listOf(value);
  if (!list.every((each) => typeof each === "string")) throw notLoki();
  return list;
}
