/**
 * An element as a cell: its values as they were sent, a name in the standard's own form, a sequence under words in the
 * place of numbers, and bytes as their size. An element without a word, as a private one is, keeps its type beside its
 * value, since nothing else says what it holds.
 */
import { formatBytes, numbersAsTexts } from "@libredb/provider-sdk/values";
import { isObject, isRawNumber, type JsonObject, textOf } from "./answer";
import { hasWord, nameOf } from "./elements";

export interface Cell {
  readonly value: unknown;
  /** The member's own text, where its value shows a number as a text. */
  readonly text?: string;
}

export function cellOf(member: unknown): Cell {
  const value = numbersAsTexts(member);
  return value === member || isRawNumber(member) ? { value } : { value, text: JSON.stringify(member) };
}

/** The spellings of a name, in the order of its one text. */
const SPELLINGS = ["Alphabetic", "Ideographic", "Phonetic"];
/** The types of a text that may be long enough to stay in the archive. */
const OF_TEXT: readonly unknown[] = ["LT", "ST", "UC", "UR", "UT"];
const MEMBERS = ["vr", "Value", "InlineBinary", "BulkDataURI"];

const hasOnly = (object: JsonObject, names: readonly string[]): boolean =>
  Object.keys(object).every((name) => names.includes(name));

/** A name as one text, its three spellings parted by `=`, or as it was sent where it has anything else. */
function personShown(name: unknown): unknown {
  if (!isObject(name) || !hasOnly(name, SPELLINGS)) return name;
  const spelled = SPELLINGS.map((spelling) => name[spelling] ?? "");
  if (!spelled.every((each) => typeof each === "string")) return name;
  return spelled.join("=").replace(/=+$/, "");
}

/** What stands for bytes, here or left in the archive, or undefined for an element that has none. */
function bytesShown(element: JsonObject): string | undefined {
  const inline = textOf(element, "InlineBinary");
  if (inline !== undefined) return `(bytes, ${formatBytes(Buffer.byteLength(inline, "base64"))})`;
  if (!Object.hasOwn(element, "BulkDataURI")) return undefined;
  return `(${OF_TEXT.includes(element.vr) ? "text" : "bytes"} in the archive, not read)`;
}

/** An element without a word: as it was sent, with what stands for its bytes in their place. */
function unnamedShown(element: JsonObject): JsonObject {
  const bytes = bytesShown(element);
  const shown = Object.entries(element).map(([name, member]): readonly [string, unknown] => {
    if (name === "InlineBinary" || name === "BulkDataURI") return [name, bytes];
    return name === "Value" && element.vr === "SQ" && Array.isArray(member)
      ? [name, member.map(itemShown)]
      : [name, member];
  });
  return Object.fromEntries(shown);
}

/** An item of a sequence, which holds elements as a row does. */
const itemShown = (item: unknown): unknown => (isObject(item) ? elementsOf(item) : item);

/** What is shown of the element `number`. */
function elementShown(number: string, element: unknown): unknown {
  if (!isObject(element)) return element;
  if (!hasWord(number)) return unnamedShown(element);
  const bytes = bytesShown(element);
  if (!hasOnly(element, MEMBERS) || (bytes !== undefined && Object.hasOwn(element, "Value")))
    return unnamedShown(element);
  if (bytes !== undefined) return bytes;
  const { vr, Value: value } = element;
  if (value === undefined) return null;
  if (!Array.isArray(value)) return value;
  if (vr === "SQ") return value.map(itemShown);
  const values = vr === "PN" ? value.map(personShown) : value;
  return values.length > 1 ? values : (values[0] ?? null);
}

/** The elements of a row or an item, each under its word, or under its number where it has none. */
export const elementsOf = (row: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(row).map(([number, element]) => [nameOf(number), elementShown(number, element)]));
