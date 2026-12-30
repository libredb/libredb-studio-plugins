/**
 * The queries Studio writes for an object of the tree, and the package's function table. A click needs no description:
 * `FIELDS(ALL)` reads every field the user may see, and SOQL asks for a LIMIT of 200 or less with it. Generate Query
 * names the fields, since that is the text a person goes on from.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";

const ROWS = 50;
const MAX_FIELDS = 100;
/** The parts of an address and of a location are fields of their own beside it, and a file is answered as an address. */
const LEFT_OUT = new Set(["address", "location", "base64"]);

export function soqlTable(path: readonly string[]): string {
  return `SELECT FIELDS(ALL) FROM ${path[0] as string} LIMIT ${ROWS}`;
}

export function soqlSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const names = columns
    .filter(({ type }) => !LEFT_OUT.has(type))
    .slice(0, MAX_FIELDS)
    .map(({ name }) => `  ${name}`);
  if (names.length === 0) return soqlTable(path);
  return `SELECT\n${names.join(",\n")}\nFROM ${path[0] as string}\nLIMIT ${ROWS}`;
}

/** The package's function table, by engine id and by the names the manifest states. */
export const SALESFORCE_FUNCTIONS = Object.freeze({
  salesforce: Object.freeze({ soqlTable, soqlSelect }),
});
