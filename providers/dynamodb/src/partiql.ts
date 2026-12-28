/**
 * Whether a PartiQL statement reads or writes, read from its first word. The read-only gate stands on this word, so the
 * reading is never wider than a server's: a character it does not know before the word is a refusal, and so is a
 * comment two servers could end at different places, behind which one of them would find another statement.
 *
 * A server takes one statement a text and no statement inside another, so the first word is the whole answer.
 */
const VERBS = Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"] as const);

export type PartiqlVerb = (typeof VERBS)[number];

const NO_VERB = "A PartiQL statement starts with SELECT, INSERT, UPDATE or DELETE. Nothing was sent.";
const DOUBTFUL_COMMENT =
  "The comment before the statement holds /*, a line end or a control character that servers read differently. Take it out, or move it behind the first word. Nothing was sent.";

/** A line end other than LF and CR LF, or a control character other than a tab. */
const DOUBTFUL_IN_LINE = /[^\P{Cc}\t]|[\u2028\u2029]/u;

export function readVerb(text: string): { readonly verb: PartiqlVerb } | { readonly refusal: string } {
  let at = 0;
  for (;;) {
    if (" \t\n\r(".includes(text.charAt(at)) && at < text.length) {
      at += 1;
    } else if (text.startsWith("--", at)) {
      const end = text.indexOf("\n", at);
      const line = text.slice(at, end === -1 ? undefined : end).replace(/\r$/, "");
      if (DOUBTFUL_IN_LINE.test(line)) return { refusal: DOUBTFUL_COMMENT };
      if (end === -1) return { refusal: NO_VERB };
      at = end + 1;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      if (end === -1) return { refusal: NO_VERB };
      // Up to the star that ends it, since `/*/` opens a comment for a reader that nests them.
      if (text.slice(at + 2, end + 1).includes("/*")) return { refusal: DOUBTFUL_COMMENT };
      at = end + 2;
    } else {
      break;
    }
  }
  const word = /^[A-Za-z0-9_$]+/.exec(text.slice(at, at + 16))?.[0].toUpperCase();
  const verb = VERBS.find((each) => each === word);
  return verb === undefined ? { refusal: NO_VERB } : { verb };
}
