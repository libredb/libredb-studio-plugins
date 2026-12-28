/**
 * A text the server wrote, where a warning, an error or a label of this package carries it: withheld when it holds the
 * API key, its control characters visible, and never longer than its place takes. A row and a source document show
 * ChirpStack's data as it is and do not pass here.
 */
import { serverText } from "./server-text";

const NAMES = 20;
const NAME_CHARACTERS = 80;

/** Control characters, line separators, and the marks that turn the direction of the text around them. */
const UNSEEN = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/** `raw` with its unseen characters as `\uXXXX`, cut to `most` characters. The key is looked for before the cut. */
export function shownText(raw: string, secretForms: readonly string[], most: number): string {
  const text = serverText(raw, secretForms).replace(
    UNSEEN,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  // A cut between the two halves of one character would leave half of it.
  return text.length <= most ? text : `${text.slice(0, most).replace(/[\ud800-\udbff]$/, "")}...`;
}

/** The sentence for the fields dropped from an answer, by name alone: 20 of them, and how many more there are. */
export function leftOut(names: Iterable<string>, secretForms: readonly string[]): string {
  const sorted = [...names].sort();
  const shown = sorted.slice(0, NAMES).map((name) => shownText(name, secretForms, NAME_CHARACTERS));
  const more = sorted.length - shown.length;
  return `Fields that carry keys were left out: ${shown.join(", ")}${more > 0 ? ` and ${more.toLocaleString("en-US")} more` : ""}.`;
}
