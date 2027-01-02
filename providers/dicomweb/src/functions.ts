/**
 * The requests Studio writes for a level of the tree, and the package's function table. They run in the browser as
 * well, so they ask for nothing of Node.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";

const LEVELS: readonly string[] = ["studies", "series", "instances"];
const MAX_LINE = 100;

/** A value of each type of filter, as it is written. */
const EXAMPLES: Readonly<Record<string, string>> = {
  date: "20260101-20260131",
  time: "090000-120000",
  text: "A100*",
  name: "Doe*",
  code: "F",
  UID: "1.2.840.113619.2.55.3",
  number: "3",
};

/** The request a click on a level runs. */
export function dicomwebTable([name = ""]: readonly string[]): string | null {
  return LEVELS.includes(name) ? `GET /${name}?limit=50` : null;
}

/** The same request, with the filters of the level above it, and how a value of each type is written. */
export function dicomwebSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string | null {
  const request = dicomwebTable(path);
  if (request === null || columns.length === 0) return request;
  const lines = ["# Filters:"];
  for (const [at, { name }] of columns.entries()) {
    const word = at === columns.length - 1 ? name : `${name},`;
    const line = `${lines.at(-1)} ${word}`;
    if (line.length > MAX_LINE) lines.push(`# ${word}`);
    else lines[lines.length - 1] = line;
  }
  const examples = Object.entries(EXAMPLES).flatMap(([type, value]) => {
    const column = columns.find((each) => each.type === type);
    return column === undefined ? [] : [`# ${column.name}=${value}`];
  });
  return [...lines, ...examples, request].join("\n");
}

/** The package's function table, by engine id and by the name the manifest states. */
export const DICOMWEB_FUNCTIONS = Object.freeze({
  dicomweb: Object.freeze({ dicomwebTable, dicomwebSelect }),
});
