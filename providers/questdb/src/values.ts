/**
 * How a cell arrives. The server writes a `LONG` as a text, so its digits are exact, and it becomes a number where that
 * keeps them. Everything else is as sent: a decimal, a UUID and a time are texts with every digit, and an array is a
 * list. A binary value is not sent at all.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { figureOf, type HeadColumn } from "./answer";
import { asIdentifier, isName } from "./names";
import { shownSentence } from "./shown";

type Converter = (cell: unknown) => unknown;

const asSent: Converter = (cell) => cell;
const CONVERTERS: Readonly<Record<string, Converter>> = Object.freeze({
  LONG: (cell) => (typeof cell === "string" ? (figureOf(cell) ?? cell) : cell),
  BINARY: () => null,
});

export function convertersOf(columns: readonly HeadColumn[]): readonly Converter[] {
  return columns.map(({ type }) => (Object.hasOwn(CONVERTERS, type) ? (CONVERTERS[type] as Converter) : asSent));
}

/** The most pairs of brackets a type is shown with. */
const MAX_DIMENSIONS = 32;

function typeOf({ type, elemType, dim }: HeadColumn): string {
  if (type !== "ARRAY" || typeof elemType !== "string") return type;
  const dimensions = figureOf(dim) ?? 1;
  return `${elemType}${"[]".repeat(Math.min(Math.max(dimensions, 1), MAX_DIMENSIONS))}`;
}

export function columnsOf(columns: readonly HeadColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map((column, at) => ({ name: names[at] as string, type: typeOf(column) }));
}

/** The most columns a notice names, and the most characters of all their names. */
const MAX_NAMED = 5;
const MAX_NAMED_CHARACTERS = 300;

/** The first of `names` that a notice shows. */
function shownOf(names: readonly string[]): readonly string[] {
  let length = 0;
  const past = names.findIndex((name, at) => at === MAX_NAMED || (length += name.length) > MAX_NAMED_CHARACTERS);
  return past === -1 ? names : names.slice(0, past);
}

/** What to say of the columns whose values the server does not send, or undefined where there is none. */
export function binaryNotice(columns: readonly HeadColumn[]): string | undefined {
  const names = columns.filter(({ type }) => type === "BINARY").map(({ name }) => name);
  if (names.length === 0) return undefined;
  const shown = shownOf(names);
  const [first = ""] = shown;
  const more = names.length - shown.length;
  const count = names.length === 1 ? "One column" : `${names.length.toLocaleString("en-US")} columns`;
  const subject = shown.length === 0 ? count : `${shown.join(", ")}${more === 0 ? "" : ` and ${more} more`}`;
  const [are, them] = names.length === 1 ? ["is", "it shows"] : ["are", "they show"];
  const read = isName(first) && shownSentence(first) === first ? asIdentifier(first) : "column";
  return shownSentence(
    `${subject} ${are} binary, which QuestDB does not send over HTTP, so ${them} as null. Read a value with base64(${read}, 1000).`,
  );
}
