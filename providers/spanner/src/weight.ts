/**
 * How much memory the values of a result are counted as, and the most of them that may stand at once: those of a part
 * of an answer and of the row it goes on with.
 */
import { SpannerError } from "./errors";
import type { SpannerType, WireValue } from "./part-decoder";

/** What a value takes beside its text, at the least. A value that is a text counts as a value and its text. */
const VALUE_BYTES = 16;
/** What a list or a struct takes beside that, with the object a struct is shown as. */
export const LIST_BYTES = 48;
/** What a struct takes beside that where a field's name is a number, since JavaScript keeps those in a table. */
const TABLE_BYTES = 256;
/** What each such field takes there. */
const NUMBERED_BYTES = 64;
/** The most of a part and the row it goes on with: a part of 32 MiB of text fits. */
export const MAX_AT_ONCE = 100_663_296;

export const tooLarge = (what: string): SpannerError =>
  new SpannerError(
    "byte-budget-refusal",
    `The result is larger than the package reads: ${what}. Ask for fewer rows or columns.`,
  );

/** The words of that bound. */
export const TOO_MUCH_AT_ONCE = `more than ${MAX_AT_ONCE / 1_048_576} MiB of values at once`;

/** What a value takes that holds `characters` of text, or none. */
export const characterBytes = (characters: number): number => VALUE_BYTES + 2 * characters;

/** Whether JavaScript keeps a field of this name by its number: one it would take as a place in a list. */
const isNumber = (name: string): boolean => /^(?:0|[1-9]\d{0,9})$/.test(name) && Number(name) < 4_294_967_295;

/** What the fields of one struct take for being called `names`, beside those names. */
export function fieldBytes(names: readonly string[]): number {
  const numbers = names.filter(isNumber).length;
  return numbers === 0 ? 0 : TABLE_BYTES + numbers * NUMBERED_BYTES;
}

/** What `value` takes, counted as `ResultBudget` counts it while it is read. */
export function weightOf(value: WireValue): number {
  if (typeof value === "string") return VALUE_BYTES + characterBytes(value.length);
  if (typeof value !== "object" || value === null) return VALUE_BYTES;
  let bytes = VALUE_BYTES + LIST_BYTES;
  if (Array.isArray(value)) for (const each of value) bytes += weightOf(each);
  else {
    bytes += fieldBytes(Object.keys(value));
    for (const [name, each] of Object.entries(value)) bytes += characterBytes(name.length) + weightOf(each);
  }
  return bytes;
}

/** Whether a value of `type` can have a field that is named by a number. */
export const hasNumbered = ({ element, fields = [] }: SpannerType): boolean =>
  (element !== undefined && hasNumbered(element)) ||
  fields.some(({ name, type }) => isNumber(name) || hasNumbered(type));

/** What the fields named by a number take in a value of `type`, which is a list as it is read and names none. */
export function numberedBytes({ element, fields = [] }: SpannerType, value: WireValue): number {
  if (!Array.isArray(value)) return 0;
  let bytes = fieldBytes(fields.map(({ name }) => name));
  if (element !== undefined) for (const each of value) bytes += numberedBytes(element, each);
  for (const [at, { type }] of fields.entries()) bytes += numberedBytes(type, value[at] ?? null);
  return bytes;
}
