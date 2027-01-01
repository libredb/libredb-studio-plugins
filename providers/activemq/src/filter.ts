/**
 * What of a filter is refused before it is sent. A filter reaches the broker as the one argument of a browse, where the
 * broker reads it as a selector of JMS. Two words of that language make it read every body as XML, and a comment hides a
 * part of the text from one reader and not from another, so neither is sent.
 *
 * A text in quotes is taken out first. `'...'` is a text in the selector language of both products, with `''` for a
 * quote inside. `"..."` is a name on Artemis, with `""` for one inside, and nothing at all on Classic or behind
 * Artemis's own prefix `hyphenated_props:`, where the broker refuses the whole filter at its first sign.
 */
import { BOUNDS, counted } from "./bounds";

const EMPTY = "where takes a filter, such as where region = 'eu'.";
/** What the bridge itself reads as no text or as an empty one, so that every message would be shown as one that matches. */
const READ_AS_NONE: ReadonlySet<string> = new Set(["[null]", '""']);
const TOO_LONG = `A filter takes at most ${counted(BOUNDS.filter)} characters.`;
const NOT_TEXT = "A filter takes no control character but tab and line breaks, and no half of a character.";
const NO_XML = "XPATH and XQUERY make the broker read every body as XML, and are not offered.";
const OPEN_QUOTE = "A quote in the filter is not closed.";
const NO_COMMENT = "A filter takes no comment here.";
const LIMIT_LAST = "limit stands before where.";

/** A control sign but tab and line breaks, which nobody sees in the editor. */
const CONTROL = /[^\P{Cc}\t\n\r]/u;

/** A word of the filter with the sign before it. A number may run straight into the word behind it, without a blank. */
const WORD = /(^|[^A-Za-z0-9_$])([A-Za-z0-9_$]+)/g;
const XML = /xpath|xquery/i;

/** Whether the broker may read one of the two words in `outside`, which holds no quotes. */
function readsXml(outside: string): boolean {
  for (const [, before = "", word = ""] of outside.matchAll(WORD)) {
    if (!XML.test(word)) continue;
    // A name may hold the word as a part of it, unless what stands in front of that part can be a number.
    const isName = /^[A-Za-z_$]/.test(word) && before !== ".";
    if (!isName || /^(?:xpath|xquery)$/i.test(word)) return true;
  }
  return false;
}

/** Why `filter` is not sent, or undefined where it is. */
export function refusalOfFilter(filter: string): string | undefined {
  if (filter === "" || READ_AS_NONE.has(filter)) return EMPTY;
  if (filter.length > BOUNDS.filter) return TOO_LONG;
  if (CONTROL.test(filter) || !filter.isWellFormed()) return NOT_TEXT;
  let outside = "";
  for (let at = 0; at < filter.length; at += 1) {
    const sign = filter.charAt(at);
    if (sign === "'" || sign === '"') {
      // A doubled quote inside closes one text and opens the next, which takes out the same.
      const end = filter.indexOf(sign, at + 1);
      if (end === -1) return OPEN_QUOTE;
      outside += " ";
      at = end;
    } else {
      const pair = filter.slice(at, at + 2);
      if (pair === "--" || pair === "/*") return NO_COMMENT;
      outside += sign;
    }
  }
  if (readsXml(outside)) return NO_XML;
  return /(?:^|\s)limit\s+[0-9]+\s*$/i.test(outside) ? LIMIT_LAST : undefined;
}
