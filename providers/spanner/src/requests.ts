/**
 * What a click on an object and "Generate Query" write in GoogleSQL. The tree calls an object of a named schema
 * `schema.name`, and each of the two is a name of its own in a statement. A `TOKENLIST` column is left out of a list
 * of columns, since no query answers one.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";

const ROWS = 50;
const quoted = (name: string): string => `\`${name.replace(/[\\`]/g, "\\$&")}\``;
const written = (path: readonly string[]): string =>
  path
    .flatMap((part) => part.split("."))
    .map(quoted)
    .join(".");

export function spannerTable(path: readonly string[]): string {
  return `SELECT * FROM ${written(path)} LIMIT ${ROWS};`;
}

export function spannerSelect(path: readonly string[], columns: readonly DialectRequestColumn[]): string {
  const names = columns.filter(({ type }) => type !== "TOKENLIST").map(({ name }) => quoted(name));
  if (names.length === 0) return spannerTable(path);
  return `SELECT\n  ${names.join(",\n  ")}\nFROM ${written(path)}\nLIMIT ${ROWS};`;
}

/** The package's function table, by engine and by the name the manifest gives a function. */
export const SPANNER_FUNCTIONS = Object.freeze({ spanner: Object.freeze({ spannerTable, spannerSelect }) });
