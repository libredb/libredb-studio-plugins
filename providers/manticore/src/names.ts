/** The name of a table, as it goes into a statement: letters, digits and _, with the cluster it is of in front. */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

const NAME = /^(?:[\p{L}\p{N}\p{M}_]{1,200}:)?@?[\p{L}\p{N}\p{M}_]{1,255}$/u;
const MAX_SHOWN = 100;

/** Whether a table can have this name, so that it can stand in backticks in a statement. */
export const isName = (name: string): boolean => NAME.test(name);

/** The one name of a path of the tree in backticks, or a refusal of one that cannot be written. */
export function nameOf(path: readonly string[]): string {
  const [name = ""] = path;
  if (path.length === 1 && isName(name)) return `\`${name}\``;
  throw refusedBeforeSend(
    shownSentence(`${name.slice(0, MAX_SHOWN)} is no name that can be written in a statement. Nothing was sent.`),
  );
}
