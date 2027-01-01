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

const MAX_NAME = 200;

/** A key or another name as a sentence holds it, cut where it is long. */
export function shownName(name: string): string {
  const characters = [...name.slice(0, 2 * MAX_NAME + 2)];
  return shownSentence(characters.length > MAX_NAME ? `${characters.slice(0, MAX_NAME).join("")}...` : name);
}
