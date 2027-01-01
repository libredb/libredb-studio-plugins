/**
 * The queries Studio writes for a value of the tree, and the package's function table. Both state the tree's own range,
 * so what was seen there is read.
 */
import { refusedBeforeSend } from "./errors";
import { UNSHOWN } from "./shown";

/** The hours the tree looks back, which the queries below repeat. */
export const TREE_HOURS = 24;

const NOT_A_VALUE = "An object of VictoriaLogs is a stream field and one of its values. Nothing was sent.";

/** The stream field and the value a path of the tree holds. */
export function valueOf(path: readonly string[]): readonly [field: string, value: string] {
  const [field, value, ...rest] = path;
  if (field === undefined || value === undefined || rest.length > 0) throw refusedBeforeSend(NOT_A_VALUE);
  return [field, value];
}

/** A character as an escape of LogsQL's strings, which know no pair of surrogates. */
function escaped(character: string): string {
  const code = (character.codePointAt(0) as number).toString(16);
  return code.length > 4 ? `\\U${code.padStart(8, "0")}` : `\\u${code.padStart(4, "0")}`;
}

/** `text` as a string of LogsQL, which reads one of JSON back as it was. */
const quoted = (text: string): string => JSON.stringify(text).replace(UNSHOWN, escaped);

/** A name LogsQL takes without quotes, and the words of its own among them. */
const PLAIN_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const WORDS = new Set(["and", "or", "not", "in"]);

/** The name of a stream field as a filter of streams writes it. */
export const nameIn = (field: string): string =>
  PLAIN_NAME.test(field) && !WORDS.has(field.toLowerCase()) ? field : quoted(field);

/** The filter of the streams whose `field` is `value`. */
export function filterOf(field: string, value: string): string {
  return `{${nameIn(field)}=${quoted(value)}}`;
}

export function victorialogsTable(path: readonly string[]): string {
  return `# since=${TREE_HOURS}h\n${filterOf(...valueOf(path))}`;
}

/** The query reads every line as it stands, and says what goes on with it. */
export function victorialogsSelect(path: readonly string[]): string {
  return `${victorialogsTable(path)}\n# Add words or field:value to the filter, or | fields, | stats in the next line.`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const VICTORIALOGS_FUNCTIONS = Object.freeze({
  victorialogs: Object.freeze({ victorialogsTable, victorialogsSelect }),
});
