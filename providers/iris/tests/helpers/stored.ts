/**
 * What of the double's server may write behind a text that looks like a read: a function or a query somebody stored,
 * which goes before the server's own of the same name, and a comment that is over sooner than it seems.
 */
import { ESCAPED_FUNCTIONS } from "../../src/functions";

/** Texts and quoted names, and comments of the two kinds: a comment that begins with these three signs is over. */
const NO_CODE = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\/\*\/|\/\*[\s\S]*?\*\/|--[^\n]*/g;
const WRITES = /^\s*(?:INSERT|UPDATE|DELETE|CREATE|DROP|TRUNCATE)\b/i;
const CALL = /(\{\s*fn\s+)?(\bFROM\s+|\bJOIN\s+)?(?:\{\s*fn\s+)?([$%]?[A-Z][A-Z0-9_]*)\s*\(/gi;

/** Whether `sql` writes on a server on which somebody stored a writing function and a writing query named `stored`. */
export function writes(sql: string, stored: string): boolean {
  const code = sql.replace(NO_CODE, " ");
  if (WRITES.test(code)) return true;
  return [...code.matchAll(CALL)].some(([, braces, table, name = ""]) => {
    if (name.toUpperCase() !== stored) return false;
    // A stored query goes first in the place of a table, and a stored function only for these names, without braces.
    return table !== undefined || (braces === undefined && ESCAPED_FUNCTIONS.includes(stored));
  });
}
