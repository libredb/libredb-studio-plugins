/**
 * An answer's text as the package reads it: what it may cost before it is parsed, and its forms. Its bytes are bounded
 * as they stream; `refusesParse` counts what those bytes turn into, since a parse of millions of small values holds
 * the process's one thread and takes many times the text's size in memory. Every time and value of a line is a text, so
 * `JSON.parse` loses no digit of them.
 */
import { jsonSize, type JsonSize } from "@libredb/provider-sdk/values";
import { notVictoriaLogs } from "./errors";

/** The most values, members and lists together, one answer may hold. */
export const ANSWER_MAX_PARTS = 1_000_000;

/** The deepest nesting read. */
export const ANSWER_MAX_DEPTH = 32;

export type JsonObject = Readonly<Record<string, unknown>>;

/** The fields of one line or row, in the order of the answer. */
export type Fields = ReadonlyMap<string, string>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why the JSON `text` is not parsed: it holds too many parts, or is nested too deep; null where it may be parsed. */
export function refusesParse(text: string): JsonSize["over"] | null {
  return jsonSize(text, { parts: ANSWER_MAX_PARTS, depth: ANSWER_MAX_DEPTH }).over ?? null;
}

export function listOf(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw notVictoriaLogs();
  return value;
}

export function objectsOf(value: unknown): readonly JsonObject[] {
  const list = listOf(value);
  if (!list.every(isObject)) throw notVictoriaLogs();
  return list;
}

/** The members of an object of texts alone, as a line and the labels of a series are. */
export function textsIn(value: unknown): Fields {
  if (!isObject(value)) throw notVictoriaLogs();
  const members = Object.entries(value);
  if (!members.every((member): member is [string, string] => typeof member[1] === "string")) throw notVictoriaLogs();
  return new Map(members);
}

/** A name or a value of a list, and how many lines have it. */
export interface Counted {
  readonly value: string;
  readonly hits: number;
}

/** The list of an answer that lists names or values, without the empty text, which stands for a field no line has. */
export function countedOf(data: unknown): readonly Counted[] {
  const list = objectsOf(isObject(data) ? data.values : undefined).map(({ value, hits }) => {
    if (typeof value !== "string" || !Number.isSafeInteger(hits)) throw notVictoriaLogs();
    return { value, hits: hits as number };
  });
  return list.filter(({ value }) => value !== "");
}
