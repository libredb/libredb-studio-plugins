/** The requests Studio writes for a table of the tree, and the package's function table. */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { CALCULATED, COMPLEX } from "./messages";
import { shownSentence } from "./shown";

const MAX_COLUMNS = 20;
const NOT_READ: readonly string[] = [CALCULATED, COMPLEX];

/** `name` in JSON's quotes, with each character that would be drawn as nothing or move the text written as its escape. */
const quoted = (name = ""): string => shownSentence(JSON.stringify(name));

export const msaccessTableRequest = ([table]: readonly string[]): string => `{"read": ${quoted(table)}}`;

export function msaccessSelectRequest(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const names = columns.filter(({ type }) => !NOT_READ.includes(type)).map(({ name }) => quoted(name));
  if (names.length === 0) return msaccessTableRequest(path);
  const listed = [...new Set(names)].slice(0, MAX_COLUMNS).join(", ");
  return `{\n  "read": ${quoted(path[0])},\n  "columns": [${listed}]\n}`;
}

export const msaccessCountRequest = ([table]: readonly string[]): string => `{"count": ${quoted(table)}}`;

/** The package's function table, by engine id and by the name the manifest states. */
export const MSACCESS_FUNCTIONS = Object.freeze({
  msaccess: Object.freeze({ msaccessTableRequest, msaccessSelectRequest, msaccessCountRequest }),
});
