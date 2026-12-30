/**
 * The names that go into the package's own statements. The server refuses a table, a view or a database of another form,
 * so none can end the quotes it stands in. A flow may have any name.
 */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

const NAME = /^[A-Za-z_:-][\w:\-.@#]{0,254}$/;
const MAX_SHOWN = 100;

/** Whether a table or a database can have this name, so that it can stand in quotes in a statement. */
export const isName = (name: string): boolean => NAME.test(name);

function checked(name: string): string {
  if (isName(name)) return name;
  const shown = name.slice(0, MAX_SHOWN).toWellFormed();
  throw refusedBeforeSend(shownSentence(`${shown} is not a name GreptimeDB can have. Nothing was sent.`));
}

/** `name` as a text in a statement. */
export const asText = (name: string): string => `'${checked(name)}'`;
/** `name` where a statement names a table, a flow or a database. */
export const asIdentifier = (name: string): string => `"${checked(name)}"`;
