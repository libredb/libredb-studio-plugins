/** A name as a query writes it, and as a sentence of the package shows it. */
import { shownSentence, UNSHOWN } from "./shown";

const MAX_SHOWN = 64;
/** What a name between angle brackets cannot hold. */
const NOT_IN_BRACKETS = /[\u0000-\u0020<>"{}|^`\\]/;

/** `name` between angle brackets, or undefined for one that cannot stand there. */
export function inBrackets(name: string): string | undefined {
  const isWritable = name !== "" && name.isWellFormed() && !NOT_IN_BRACKETS.test(name) && name.search(UNSHOWN) === -1;
  return isWritable ? `<${name}>` : undefined;
}

export const shownName = (name: string): string =>
  shownSentence(name.length > MAX_SHOWN ? `${name.slice(0, MAX_SHOWN)}...` : name);
