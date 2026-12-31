/**
 * The queries Studio writes for a value of the tree, and the package's function table. Both state the tree's own range,
 * so what was seen there is read.
 */
import { refusedBeforeSend } from "./errors";
import { labelName } from "./routes";
import { UNSHOWN } from "./shown";

/** The hours the tree looks back, which the queries below repeat. */
export const TREE_HOURS = 24;

const NOT_A_VALUE = "An object of Loki is a label and one of its values. Nothing was sent.";

/** The label and the value a path of the tree holds. */
export function valueOf(path: readonly string[]): readonly [label: string, value: string] {
  const [label, value, ...rest] = path;
  if (label === undefined || value === undefined || rest.length > 0) throw refusedBeforeSend(NOT_A_VALUE);
  return [label, value];
}

/** A character as an escape of LogQL's strings, which are Go's: they know no pair of surrogates. */
function escaped(character: string): string {
  const code = (character.codePointAt(0) as number).toString(16);
  return code.length > 4 ? `\\U${code.padStart(8, "0")}` : `\\u${code.padStart(4, "0")}`;
}

/** The selector of the streams whose `label` is `value`. LogQL reads a string of JSON back as it was. */
export function matcherOf(label: string, value: string): string {
  return `{${labelName(label)}=${JSON.stringify(value).replace(UNSHOWN, escaped)}}`;
}

export function lokiTable(path: readonly string[]): string {
  return `# since=${TREE_HOURS}h\n${matcherOf(...valueOf(path))}`;
}

/** The filter matches every line as it stands, and shows where a text goes. */
export function lokiSelect(path: readonly string[]): string {
  return `${lokiTable(path)} |= ""\n# Add | json or | logfmt to read the fields of a line.`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const LOKI_FUNCTIONS = Object.freeze({
  loki: Object.freeze({ lokiTable, lokiSelect }),
});
