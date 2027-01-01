/** The values of an answer as the cells of a table. A member that is absent or null is an absent cell. */
import { isRawNumber, numbersAsTexts } from "@libredb/provider-sdk/values";
import { isObject } from "./answer";
import { notBridge } from "./errors";

/** A member of an object, undefined where there is no such object or member. */
export const memberOf = (value: unknown, name: string): unknown =>
  isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;

/** A text as it is, and undefined for anything else. */
export const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A text that says something: both brokers write an empty one for a filter or a user that is none. */
export const wordOf = (value: unknown): string | undefined => (value === "" ? undefined : textOf(value));

/** A name, without which an entry of an answer is none of the broker's. */
export function nameOf(value: unknown): string {
  if (typeof value !== "string") throw notBridge();
  return value;
}

/** A value as it is, a number that a double would change as the text of its digits. */
export const cellOf = (value: unknown): unknown => (value === null ? undefined : numbersAsTexts(value));

/** A figure, which Artemis writes as a text in its lists. One of more digits than a number holds stays a text. */
export function figureOf(value: unknown): unknown {
  return typeof value === "string" && /^-?[0-9]{1,15}$/.test(value) ? Number(value) : cellOf(value);
}

/** A yes or no, which Artemis writes as a text in its lists. */
export function flagOf(value: unknown): unknown {
  return value === "true" ? true : value === "false" ? false : cellOf(value);
}

/** A time as a broker writes one that is no number: ISO 8601, in the broker's own time zone. */
const WRITTEN_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/;

/**
 * A time, in milliseconds since 1970 or as a text, as ISO 8601 in UTC. The first moment of 1970 stands for none, and one
 * no calendar holds stays as it came.
 */
export function timeOf(value: unknown): unknown {
  const at = typeof value === "string" && WRITTEN_TIME.test(value) ? Date.parse(value) : value;
  if (at === 0) return undefined;
  if (typeof at !== "number") return cellOf(at);
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? value : time.toISOString();
}

/** A count that a notice compares, 0 where the broker tells none. */
export const countOf = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : isRawNumber(value) ? Number(value.rawJSON) : 0;

/** The order of a list: by the code points of a name, as a dump of it would be. */
export function byCodePoint(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}
