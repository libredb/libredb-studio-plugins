/**
 * How the tree names an object: one step that holds its kind and its name, such as `sheet:Orders`. A sheet, a table and
 * a named range may share a name, and what writes a request for an object is handed its path alone. The step is split
 * at its first colon, so a title may hold one.
 */
import { refusedBeforeSend } from "./errors";
import { SOURCE_KINDS, type SourceKind } from "./request";

const NOT_A_PATH = "An object of a spreadsheet is named by one step, such as sheet:Orders.";

export const objectPath = (kind: SourceKind, name: string): readonly string[] => [`${kind}:${name}`];

export function readObjectPath(path: readonly string[]): { readonly kind: SourceKind; readonly name: string } {
  const [step = "", ...rest] = path;
  const at = step.indexOf(":");
  const kind = SOURCE_KINDS.find((each) => each === step.slice(0, at));
  if (kind === undefined || rest.length > 0) throw refusedBeforeSend(NOT_A_PATH);
  return { kind, name: step.slice(at + 1) };
}
