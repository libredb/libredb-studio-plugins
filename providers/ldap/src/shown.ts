/**
 * The one rule for a sentence of the package that repeats a word the user typed, such as a member the editor does not
 * take or the name of a database, wherever it leaves the package.
 *
 * Studio shows such a sentence as one line of text. A confirmation reader's sentence holding a control, format or
 * separator character is refused by Studio's check of the function's answer, and a console refusal holding one reaches
 * the client as it is: a bidi override reorders the sentence around it, a line separator breaks it and a zero-width
 * character hides in it. So each such character of the sentence is written as the \u escape of each of its UTF-16 code
 * units, which names what was typed without drawing it. Nothing else of the sentence changes.
 */

/**
 * A character a sentence shown as one line must not hold: a control, a format or a separator character, and any other
 * that is drawn as nothing, such as a variation selector, a Hangul filler or the blank Braille pattern.
 */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/gu;

/** `sentence` with each character `UNSHOWN` matches written as the \u escape of each of its UTF-16 code units. */
export function shownSentence(sentence: string): string {
  return sentence.replace(UNSHOWN, (character) =>
    Array.from(
      { length: character.length },
      (_, at) => `\\u${character.charCodeAt(at).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

/** The names a sentence lists. */
const MAX_LISTED = 10;

/** `names` as a sentence lists them, the first of them where they are many. */
export function listed(names: Iterable<string>): string {
  const all = Array.from(names, shownSentence);
  const more = all.length - MAX_LISTED;
  return more > 0 ? `${all.slice(0, MAX_LISTED).join(", ")} and ${more} more` : all.join(", ");
}
