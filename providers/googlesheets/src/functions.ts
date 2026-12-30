/** The requests Studio writes for an object of the tree, and the package's function table. */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { readObjectPath } from "./object-path";

const MAX_COLUMNS = 50;
/** A character that would be drawn as nothing, or that moves or breaks the text around it. */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/gu;

const escaped = (character: string): string =>
  Array.from(
    { length: character.length },
    (_, at) => `\\u${character.charCodeAt(at).toString(16).padStart(4, "0")}`,
  ).join("");

/** `name` in JSON's quotes, with each character nobody would see written as its escape. */
const quoted = (name: string): string => JSON.stringify(name).replace(UNSHOWN, escaped);

function googleSheetsTableRequest(path: readonly string[]): string {
  const { kind, name } = readObjectPath(path);
  return `{"${kind}": ${quoted(name)}}`;
}

function googleSheetsSelectRequest(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  if (columns.length === 0) return googleSheetsTableRequest(path);
  const { kind, name } = readObjectPath(path);
  const names = [...new Set(columns.map((column) => column.name))].slice(0, MAX_COLUMNS);
  const listed = names.map((column) => `    ${quoted(column)}`).join(",\n");
  return `{\n  "${kind}": ${quoted(name)},\n  "columns": [\n${listed}\n  ]\n}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const GOOGLE_SHEETS_FUNCTIONS = Object.freeze({
  googlesheets: Object.freeze({ googleSheetsTableRequest, googleSheetsSelectRequest }),
});
