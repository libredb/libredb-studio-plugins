/** What the readers of an answer take from it: a member of the wrong form is no answer of Google's. */
import type { JsonObject } from "./client";
import { notGoogle } from "./refusals";

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The objects of a list; a list left out is an empty one. */
export function objectsOf(value: unknown): readonly JsonObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw notGoogle();
  return value;
}

/** A place or a count; one left out is `absent`, which is 0 but for an end that is open. */
export function countOf(value: unknown, absent = 0): number {
  if (value === undefined) return absent;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw notGoogle();
  return value as number;
}

export function textOf(value: unknown): string {
  if (typeof value !== "string") throw notGoogle();
  return value;
}
