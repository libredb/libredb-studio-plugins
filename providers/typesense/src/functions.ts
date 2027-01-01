/**
 * The requests Studio writes for an object of the tree, and the package's function table. Both read fifty documents
 * without the numbers of vectors and the bytes of images, which fill a screen and say nothing there; Generate Query
 * names the fields too, so they are there to take out.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { shownSentence } from "./shown";

const MAX_FIELDS = 20;
/** A name a list of fields reads as the name of one field. */
const PLAIN_FIELD = /^[^,()$*\s]+$/;
const LARGE = /^(?:float\[\d|image\b)/;

const jsonOf = (value: string): string => shownSentence(JSON.stringify(value));
/** The object's name in JSON's quotes, with each character that would be drawn as nothing written as its escape. */
const nameIn = (path: readonly string[]): string => jsonOf(path[0] ?? "");

/** The names of the columns a list can name, those with large values and the others. */
function sorted(columns: readonly DialectRequestColumn[]) {
  const named = columns.filter(({ name }) => PLAIN_FIELD.test(name));
  const isLarge = ({ type }: DialectRequestColumn): boolean => LARGE.test(type ?? "");
  const namesOf = (some: readonly DialectRequestColumn[]) => some.map(({ name }) => name);
  return { large: namesOf(named.filter(isLarge)), plain: namesOf(named.filter((column) => !isLarge(column))) };
}

export function typesenseTable(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const { large } = sorted(columns);
  const without = large.length === 0 ? "" : `"exclude_fields": ${jsonOf(large.join(","))}, `;
  return `{"search": {"collection": ${nameIn(path)}, "q": "*", ${without}"enable_curations": false, "limit": 50}}`;
}

export function typesenseSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const { plain } = sorted(columns);
  if (plain.length === 0) return typesenseTable(path, columns);
  return `{
  "search": {
    "collection": ${nameIn(path)},
    "q": "*",
    "include_fields": ${jsonOf(plain.slice(0, MAX_FIELDS).join(","))},
    "enable_curations": false,
    "limit": 50
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const TYPESENSE_FUNCTIONS = Object.freeze({
  typesense: Object.freeze({ typesenseTable, typesenseSelect }),
});
