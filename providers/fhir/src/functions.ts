/**
 * The requests Studio writes for a kind of the tree, and the package's function table. They run in the browser as
 * well, so they ask for nothing of Node.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { KIND } from "./routes";

const MAX_FILTERS = 40;
const MAX_LINE = 100;

/** The request a click on a kind runs. */
export function fhirTable([name = ""]: readonly string[]): string | null {
  return KIND.test(name) ? `GET ${name}?_count=50` : null;
}

/** The same request, with the filters of the kind above it to choose from. */
export function fhirSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string | null {
  const request = fhirTable(path);
  if (request === null || columns.length === 0) return request;
  const lines = ["# Filters:"];
  const filters = columns.slice(0, MAX_FILTERS).map(({ name, type }) => `${name} (${type})`);
  for (const [at, filter] of filters.entries()) {
    const word = at === filters.length - 1 ? filter : `${filter},`;
    const line = `${lines.at(-1)} ${word}`;
    if (line.length > MAX_LINE) lines.push(`# ${word}`);
    else lines[lines.length - 1] = line;
  }
  return [...lines, request].join("\n");
}

/** The package's function table, by engine id and by the name the manifest states. */
export const FHIR_FUNCTIONS = Object.freeze({
  fhir: Object.freeze({ fhirTable, fhirSelect }),
});
