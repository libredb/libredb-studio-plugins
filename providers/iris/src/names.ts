/** A name of the tree, held to what a name can be before it goes into a question or a statement. */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

const NAME = /^[^\p{Cc}]{1,255}$/u;
const MAX_SHOWN = 100;

/** `name`, or a refusal of one no object can have. */
export function nameOf(name: string): string {
  if (NAME.test(name) && name.isWellFormed()) return name;
  const shown = shownSentence(name.slice(0, MAX_SHOWN).toWellFormed());
  throw refusedBeforeSend(`"${shown}" is not a name InterSystems IRIS can have. Nothing was sent.`);
}

/** A name in double quotes. The server takes none with a dot in it apart, so each part is quoted by itself. */
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The names of a path as a statement writes them. */
export const asPath = (path: readonly string[]): string => path.map((name) => quoted(nameOf(name))).join(".");
