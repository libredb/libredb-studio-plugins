/**
 * The text of a JSON list read from its bytes with few copies of them, for a list whose elements are many megabytes.
 *
 * `JSON.parse` reads a text, so the bytes, their text and the values it makes of that stand in memory at the same time,
 * and a text takes two bytes for each of its characters once one of them is outside Latin-1: a row that holds a value
 * of 30 MB takes 150 that way. Here a long string is decoded from the bytes it stands in, its escapes resolved in place
 * before that, and is set into what the parser reads of the list without it. The bytes are given back before the parser
 * runs, so no more than two copies of such a string ever stand there.
 *
 * The parser alone says what is JSON. A long string it would refuse stays in the text it reads, and of the others the
 * quotes stay, an empty string in their place, so a text is refused here where `JSON.parse` refuses it. A long string
 * stays in that text as well, at a third copy, where it has no place to be set to by indexes alone (in an object, or more
 * than `MOST_LISTS` lists deep) or where UTF-8 cannot hold it (with half a surrogate pair).
 *
 * An element that is a list is a row, and where its lists and objects have too many parts together to be made values of
 * (row-parts.ts), each of these is decoded and set the same way, as the text it came as. The parser never sees such a
 * text: its brackets are held to close as they opened, and what stands between them is shown as it came.
 */
import { BATCH_MAX_BYTES } from "../calls/results";
import { ROW_MAX_PARTS } from "../calls/row-parts";

const QUOTE = 0x22;
const COMMA = 0x2c;
const SLASH = 0x2f;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const LETTER_U = 0x75;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;
/** The first byte that may stand in a string as it is: JSON has the control characters below it escaped. */
const SPACE = 0x20;

/** From how many bytes a string is a long one: below that, its own decoding costs more than its copies. */
export const LONG_STRING_BYTES = 4096;

/** How many lists deep a long string may stand: an element, a cell of a row, or an item of a cell that is a list. */
const MOST_LISTS = 3;

/** What stands in the place of an index for an object around what is read: its members have none. */
const IN_OBJECT = -1;

/** The failure of a text whose brackets close crosswise, of the class the parser's own has. */
function crosswise(): SyntaxError {
  return new SyntaxError("A bracket of the JSON text is closed by one of the other kind.");
}

/**
 * What is decoded from its bytes: a long string, or a list or object of a row that stays text. Its characters stand
 * between two others, the quotes or the brackets, and its place is the index it has in each list around it.
 */
interface Decoded {
  readonly kind: "string" | "escaped string" | "text";
  readonly from: number;
  readonly to: number;
  readonly place: readonly number[];
}

/** The character an escape of one letter stands for, or -1 where JSON has no such escape. */
function escapedCharacter(letter: number | undefined): number {
  switch (letter) {
    case QUOTE:
    case SLASH:
    case BACKSLASH:
      return letter;
    case 0x62:
      return 0x08;
    case 0x66:
      return 0x0c;
    case 0x6e:
      return 0x0a;
    case 0x72:
      return 0x0d;
    case 0x74:
      return 0x09;
    default:
      return -1;
  }
}

/** The number of the four hexadecimal digits at `at`, or -1 where there are none. */
function hexadecimal(bytes: Buffer, at: number): number {
  let number = 0;
  for (let digit = at; digit < at + 4; digit += 1) {
    const byte = bytes[digit] ?? 0;
    // A capital letter's bit apart, a letter is its small one.
    const letter = byte | 0x20;
    if (byte >= 0x30 && byte <= 0x39) number = number * 16 + byte - 0x30;
    else if (letter >= 0x61 && letter <= 0x66) number = number * 16 + letter - 0x57;
    else return -1;
  }
  return number;
}

/** The character of the `\u` escape at `at`, a surrogate pair's two escapes as one, or -1 of no escape and half a pair. */
function unicodeCharacter(bytes: Buffer, at: number): number {
  const unit = hexadecimal(bytes, at + 2);
  if (unit < 0xd800 || unit > 0xdfff) return unit;
  const second = bytes[at + 6] === BACKSLASH && bytes[at + 7] === LETTER_U ? hexadecimal(bytes, at + 8) : -1;
  if (unit > 0xdbff || second < 0xdc00 || second > 0xdfff) return -1;
  return 0x10000 + (unit - 0xd800) * 0x400 + second - 0xdc00;
}

/**
 * What of the list `bytes` is decoded from its bytes, in its order: the strings of `longBytes` or more, and the lists and
 * objects of a row that has too many parts.
 *
 * @throws {SyntaxError} Where a bracket is closed by one of the other kind.
 */
function piecesOf(bytes: Buffer, longBytes: number): Decoded[] {
  const found: Decoded[] = [];
  /** The index in each list around what is read, with `IN_OBJECT` for each object, and how many of these there are. */
  const place: number[] = [];
  let objects = 0;
  /** Of the row that is read: how much was found before it, and its lists and objects with their parts and bytes. */
  let before = 0;
  let nested: Decoded[] = [];
  let parts = 0;
  let size = 0;
  /** Where the list or object of the row began that is read, or -1 outside of one. */
  let opened = -1;
  const opens = (at: number): void => {
    if (objects === 0 && place.length === 1) {
      before = found.length;
      nested = [];
      parts = 0;
      size = 0;
    }
    if (objects === 0 && place.length === 2) opened = at;
    if (opened !== -1) parts += 1;
  };
  const closed = (at: number): void => {
    if (objects !== 0) return;
    if (opened !== -1 && place.length === 2) {
      nested.push({ kind: "text", from: opened + 1, to: at, place: [...place] });
      size += at + 1 - opened;
      opened = -1;
    }
    if (place.length === 1 && parts > ROW_MAX_PARTS && size >= BATCH_MAX_BYTES) {
      const own = found.splice(before).filter((string) => string.place.length === 2);
      // One at a time: a row may have more cells than a call takes arguments.
      for (const piece of [...own, ...nested].toSorted((one, other) => one.from - other.from)) found.push(piece);
    }
  };
  for (let at = 0; at < bytes.length; at += 1) {
    switch (bytes[at]) {
      case QUOTE: {
        const from = at + 1;
        let hasEscapes = false;
        // Whether it is a string for the parser, and one that UTF-8 can hold, which half a surrogate pair is not.
        let isWhole = true;
        for (at = from; at < bytes.length && bytes[at] !== QUOTE; at += 1) {
          if (bytes[at] !== BACKSLASH) {
            if (bytes[at]! < SPACE) isWhole = false;
            continue;
          }
          hasEscapes = true;
          at += 1;
          if (bytes[at] !== LETTER_U) {
            if (escapedCharacter(bytes[at]) === -1) isWhole = false;
            continue;
          }
          const character = unicodeCharacter(bytes, at - 1);
          if (character === -1) isWhole = false;
          else at += character < 0x10000 ? 4 : 10;
        }
        if (isWhole && at - from >= longBytes && objects === 0 && place.length <= MOST_LISTS) {
          found.push({ kind: hasEscapes ? "escaped string" : "string", from, to: at, place: [...place] });
        }
        break;
      }
      case LIST_OPENS:
        opens(at);
        place.push(0);
        break;
      case LIST_CLOSES:
        if (place.pop() === IN_OBJECT) throw crosswise();
        closed(at);
        break;
      case OBJECT_OPENS:
        opens(at);
        place.push(IN_OBJECT);
        objects += 1;
        break;
      case OBJECT_CLOSES:
        if (place.pop() !== IN_OBJECT) throw crosswise();
        objects -= 1;
        closed(at);
        break;
      case COMMA:
        if (opened !== -1) parts += 1;
        if (objects === 0) place[place.length - 1]! += 1;
        break;
      default:
    }
  }
  return found;
}

/** Writes `character` at `at` as UTF-8, and answers where what follows it goes. */
function write(bytes: Buffer, at: number, character: number): number {
  if (character < 0x80) {
    bytes[at] = character;
    return at + 1;
  }
  const more = character < 0x800 ? 1 : character < 0x10000 ? 2 : 3;
  // The first byte has as many of its highest bits set as the character takes bytes; it keeps the lowest eight of these.
  bytes[at] = (0xff00 >> (more + 1)) | (character >> (6 * more));
  for (let byte = 1; byte <= more; byte += 1) {
    bytes[at + byte] = 0x80 | ((character >> (6 * (more - byte))) & 0x3f);
  }
  return at + 1 + more;
}

/**
 * What `piece` is as a string. The escapes of one are resolved in `bytes`, since each takes more of them than its
 * character does, and one that stays text leaves quotes there in the place of its brackets.
 */
function decoded(bytes: Buffer, { kind, from, to }: Decoded): string {
  if (kind === "string") return bytes.toString("utf8", from, to);
  if (kind === "text") {
    const text = bytes.toString("utf8", from - 1, to + 1);
    bytes[from - 1] = QUOTE;
    bytes[to] = QUOTE;
    return text;
  }
  let written = from;
  for (let at = from; at < to; at += 1) {
    if (bytes[at] !== BACKSLASH) {
      bytes[written] = bytes[at]!;
      written += 1;
    } else if (bytes[at + 1] === LETTER_U) {
      const character = unicodeCharacter(bytes, at);
      written = write(bytes, written, character);
      at += character < 0x10000 ? 5 : 11;
    } else {
      at += 1;
      bytes[written] = escapedCharacter(bytes[at]);
      written += 1;
    }
  }
  return bytes.toString("utf8", from, written);
}

/** Gives back the memory of `bytes`, which has it for itself: a collection of the heap can be long in coming. */
export function giveBack(bytes: Buffer): void {
  (bytes.buffer as ArrayBuffer).transfer(0);
}

/**
 * What `parse` answers of the text of the list `bytes`, its strings of `longBytes` or more decoded from their bytes, and
 * the lists and objects of a row with too many parts as the text they are, whose places in their rows go into
 * `textPlaces`: `parse` finds an empty string in the place of each. It takes over the memory of `bytes`, which holds
 * nothing else: it writes there and gives it back.
 *
 * @throws What `parse` throws, a SyntaxError of `JSON.parse` where the text is no JSON; a SyntaxError where a bracket is
 * closed by one of the other kind; and a TypeError where `parse` left no empty string in the place of one it found there.
 */
export function readList(
  bytes: Buffer,
  longBytes: number,
  parse: (text: string) => unknown = JSON.parse,
  textPlaces: Set<number> = new Set(),
): unknown[] {
  let pieces: readonly Decoded[];
  let values: readonly string[];
  let text: string;
  try {
    pieces = piecesOf(bytes, longBytes);
    values = pieces.map((piece) => decoded(bytes, piece));
    /** How much of the text is in its place, once what stands in the pieces is left out. */
    let length = pieces[0]?.from ?? bytes.length;
    for (const [index, { to }] of pieces.entries()) {
      const next = pieces[index + 1]?.from ?? bytes.length;
      bytes.copyWithin(length, to, next);
      length += next - to;
    }
    text = bytes.toString("utf8", 0, length);
  } finally {
    giveBack(bytes);
  }
  const list = parse(text) as unknown[];
  for (const [index, { kind, place }] of pieces.entries()) {
    const last = place.at(-1)!;
    let around: unknown = list;
    for (const at of place.slice(0, -1)) around = Array.isArray(around) ? around[at] : undefined;
    if (!Array.isArray(around) || around[last] !== "") {
      throw new TypeError(
        "The parser of a JSON answer's rows has to keep every list and the place of each of its items.",
      );
    }
    around[last] = values[index];
    if (kind === "text") textPlaces.add(last);
  }
  return list;
}
