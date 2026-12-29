/**
 * When the documents and lists of a row stay the text they came as.
 *
 * As a value such a text can take many times its own size, and what it takes goes by how many parts it has rather than
 * by how long it is, a part being a comma or an opening bracket. So the parts of a row of 1 MiB or more are counted
 * before a value is made of it, and one that has too many is shown as its text, of which nothing is lost. A smaller row
 * takes 40 MB at the very most, and is not counted.
 *
 * Measured on Node 24, a list of one number each takes 64 bytes an item, and an object with a number for its key 352 of
 * its nine bytes of text, which makes 176 a part and is the most of any found. At `ROW_MAX_PARTS` the values of one row
 * take 44 MB that way. The smallest server Studio is made for has 512 MiB and a heap of 256: a row of 1,000,000 such
 * parts, 4.5 MB of text, ended it for one person, and so did ten people who each read rows of 1 MiB of them at once.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "./results";
import type { Warning } from "./types";

/** The most parts the documents and lists of one row may have together for values to be made of them. */
export const ROW_MAX_PARTS = 250_000;

/** The most columns the warning of a result names. */
const NAMED_COLUMNS = 5;

const QUOTE = 0x22;
const COMMA = 0x2c;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const OBJECT_OPENS = 0x7b;

/** Where the string that opens at `start` ends: its closing quote, or the end of the text. */
function endOfString(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end;
  }
  return text.length;
}

/** How many parts `text` has, counted no further than one past `limit`. */
function partsOf(text: string, limit: number): number {
  let parts = 0;
  for (let at = 0; at < text.length && parts <= limit; at += 1) {
    const code = text.charCodeAt(at);
    if (code === QUOTE) at = endOfString(text, at);
    else if (code === COMMA || code === LIST_OPENS || code === OBJECT_OPENS) parts += 1;
  }
  return parts;
}

/**
 * Whether the documents and lists of one row, `texts` as the server wrote them, stay those texts: they take 1 MiB or more
 * together and have more than `ROW_MAX_PARTS` parts. It reads JSON, and any text with JSON's strings, brackets and commas.
 */
export function staysText(texts: readonly string[]): boolean {
  if (texts.reduce((characters, { length }) => characters + length, 0) < BATCH_MAX_BYTES) return false;
  let left = ROW_MAX_PARTS;
  for (const text of texts) {
    left -= partsOf(text, left);
    if (left < 0) return true;
  }
  return false;
}

/** A text that is written a piece at a time. */
export interface TextInPieces {
  /** Adds `piece` at its end, unless the text `isTooLong` already. */
  add(piece: string): void;
  /** Whether it is longer than a page can show (`PAGE_MAX_BYTES`), so that what is left of it need not be written. */
  readonly isTooLong: boolean;
  toString(): string;
}

/** How many characters of its pieces a text holds as they came. */
const PIECES_LENGTH = 16_384;

/**
 * The text of a row's document or list whose server sends none, for a package to write where it has more than
 * `ROW_MAX_PARTS` parts: each scalar in it as a piece, and each bracket, comma and key. It takes the memory of its text,
 * and not of all its pieces, which many small strings and the string they are added to take many times.
 */
export function textInPieces(): TextInPieces {
  const written: string[] = [];
  let pieces: string[] = [];
  let held = 0;
  let length = 0;
  return {
    add(piece): void {
      if (length > PAGE_MAX_BYTES) return;
      pieces.push(piece);
      length += piece.length;
      held += piece.length;
      if (held < PIECES_LENGTH) return;
      written.push(pieces.join(""));
      pieces = [];
      held = 0;
    },
    get isTooLong(): boolean {
      return length > PAGE_MAX_BYTES;
    },
    toString: () => [...written, ...pieces].join(""),
  };
}

/** What a result says of itself where documents and lists in `columns`, their columns' names, stay text. */
export function staysTextWarning(columns: readonly string[]): Warning {
  const named = columns.slice(0, NAMED_COLUMNS).map((name) => `"${name}"`);
  const more = columns.length - named.length;
  const where = `${columns.length === 1 ? "column" : "columns"} ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return {
    message: `A row with more than ${ROW_MAX_PARTS.toLocaleString("en-US")} items in its documents and lists shows them as text, here in ${where}.`,
  };
}
