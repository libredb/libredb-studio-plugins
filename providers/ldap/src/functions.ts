/**
 * The commands Studio writes for an entry of the key browser and for an object class of the tree, and the package's
 * function table. They run in the browser as well, so they ask for nothing of Node.
 */
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { dnOf, isEntryKey } from "./entry-keys";

const TOOL = "ldapsearch";

const readEntry = (key: string): string => `${TOOL} -b ${quoteShellWord(dnOf(key))} -s base`;

/** A sign of the filter's own stands in a value by its number (RFC 4515). */
const inFilter = (value: string): string => value.replace(/[\\()*]/g, (sign) => `\\${sign.charCodeAt(0).toString(16)}`);

const findEntries = (name: string): string => `${TOOL} ${quoteShellWord(`(objectClass=${inFilter(name)})`)}`;

function ldapEntryRequest([name = ""]: readonly string[]): string {
  return isEntryKey(name) ? readEntry(name) : findEntries(name);
}

const ACTIONS: Readonly<Record<string, (name: string) => string>> = Object.freeze({
  read: readEntry,
  children: (key) => `${TOOL} -b ${quoteShellWord(dnOf(key))} -s one`,
  operational: (key) => `${readEntry(key)} '(objectClass=*)' '*' '+'`,
  entries: findEntries,
});

/** The command of a row's action, called with an action the manifest states. */
function ldapRowAction([name = ""]: readonly string[], actionId: string): string {
  const write = Object.hasOwn(ACTIONS, actionId) ? ACTIONS[actionId] : undefined;
  if (write === undefined) throw new Error("LDAP has no such action.");
  return write(name);
}

/** The package's function table, by engine id and by the name the manifest states. */
export const LDAP_FUNCTIONS = Object.freeze({
  ldap: Object.freeze({ ldapEntryRequest, ldapRowAction }),
});
