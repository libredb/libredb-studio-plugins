/** The name of a table or a view, as it goes into a statement. The server allows neither quote in one. */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

const NAME = /^[^'"\p{Cc}]{1,255}$/u;
const MAX_SHOWN = 100;

/** Whether a table or a column can have this name, so that it can stand in quotes in a statement. */
export const isName = (name: string): boolean => NAME.test(name) && name.isWellFormed();

/** The one name of a path of the tree, or a refusal of one no table can have. */
export function nameOf(path: readonly string[]): string {
  const [name = ""] = path;
  if (path.length === 1 && isName(name)) return name;
  throw refusedBeforeSend(
    shownSentence(`${name.slice(0, MAX_SHOWN)} is not a name QuestDB can have. Nothing was sent.`),
  );
}

/** `name` as the argument of a function. */
export const asText = (name: string): string => `'${name}'`;
/** `name` where a statement names a table or a column. */
export const asIdentifier = (name: string): string => `"${name}"`;
