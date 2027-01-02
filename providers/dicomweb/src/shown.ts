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

const MAX_NAME = 64;

/** A name of the editor's text or of the server, such as a filter's, as a sentence holds it. */
export const shownName = (name: string): string =>
  shownSentence(name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}...` : name);

const ELEMENT = /^(?:[A-Za-z]+|[\dA-Fa-f]{8})(?:\.(?:[A-Za-z]+|[\dA-Fa-f]{8}))*$/;

/**
 * A name of the editor's text where it is written as an element is, or undefined. What is written in another way may hold
 * a value that was typed in the wrong place, which no sentence repeats.
 */
export const namedElement = (name: string): string | undefined => (ELEMENT.test(name) ? shownName(name) : undefined);
