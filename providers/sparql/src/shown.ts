/**
 * The one rule for a sentence of the package that echoes a word of the editor's text or a name the server sent.
 *
 * Studio shows such a sentence as one line of text, and refuses a confirmation reader's sentence that holds a control,
 * format or separator character: a bidi override would reorder the sentence around it, a line separator break it and a
 * zero-width character hide in it. So each such character is written as the \u escape of each of its UTF-16 code
 * units, which names what was typed without drawing it. Nothing else of the sentence changes.
 */

/**
 * A character a sentence shown as one line must not hold: a control, a format or a separator character, and any other
 * that is drawn as nothing, such as a variation selector, a Hangul filler or the blank Braille pattern.
 */
export const UNSHOWN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/gu;

/** `sentence` with each character `UNSHOWN` matches written as the \u escape of each of its UTF-16 code units. */
export function shownSentence(sentence: string): string {
  return sentence.replace(UNSHOWN, (character) =>
    Array.from(
      { length: character.length },
      (_, at) => `\\u${character.charCodeAt(at).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

const MAX_TOKEN = 80;

/** One token of the editor's text as a sentence quotes it: its first 80 characters, drawn in full. */
export function shownToken(token: string): string {
  return shownSentence(token.length > MAX_TOKEN ? `${token.slice(0, MAX_TOKEN).toWellFormed()}...` : token);
}
