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
 * quotes stay, an empty string in their place, so a text is refused here exactly where `JSON.parse` refuses it. A long
 * string stays in that text as well, at a third copy, where it has no place to be set to by indexes alone (in an object,
 * or more than `MOST_LISTS` lists deep) or where UTF-8 cannot hold it (with half a surrogate pair).
 */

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

/** A long string: where its characters stand, and its place, as the index it has in each list around it. */
interface LongString {
  readonly from: number;
  readonly to: number;
  readonly hasEscapes: boolean;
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

/** The long strings of the list `bytes`, of `longBytes` or more, that are decoded from their bytes, in their order. */
function longStrings(bytes: Buffer, longBytes: number): LongString[] {
  const found: LongString[] = [];
  /** The index in each list around what is read, and how many objects are around it: their members have no index. */
  const place: number[] = [];
  let objects = 0;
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
          found.push({ from, to: at, hasEscapes, place: [...place] });
        }
        break;
      }
      case LIST_OPENS:
        place.push(0);
        break;
      case LIST_CLOSES:
        place.pop();
        break;
      case OBJECT_OPENS:
        objects += 1;
        break;
      case OBJECT_CLOSES:
        objects -= 1;
        break;
      case COMMA:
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

/** The value of `string`, whose escapes are resolved in `bytes`: each takes more of them than its character does. */
function decoded(bytes: Buffer, { from, to, hasEscapes }: LongString): string {
  if (!hasEscapes) return bytes.toString("utf8", from, to);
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
 * What `parse` answers of the text of the list `bytes`, its strings of `longBytes` or more decoded from their bytes:
 * `parse` finds an empty string in the place of each. It takes over the memory of `bytes`, which holds nothing else: it
 * writes there and gives it back.
 *
 * @throws What `parse` throws, a SyntaxError of `JSON.parse` where the text is no JSON, and a TypeError where `parse`
 * left no empty string in the place of a long one.
 */
export function readList(bytes: Buffer, longBytes: number, parse: (text: string) => unknown = JSON.parse): unknown[] {
  const strings = longStrings(bytes, longBytes);
  const values = strings.map((string) => decoded(bytes, string));
  /** How much of the text is in its place, once what stands in the long strings is left out. */
  let length = strings[0]?.from ?? bytes.length;
  for (const [index, { to }] of strings.entries()) {
    const next = strings[index + 1]?.from ?? bytes.length;
    bytes.copyWithin(length, to, next);
    length += next - to;
  }
  const text = bytes.toString("utf8", 0, length);
  giveBack(bytes);
  const list = parse(text) as unknown[];
  for (const [index, { place }] of strings.entries()) {
    const last = place.at(-1)!;
    let around: unknown = list;
    for (const at of place.slice(0, -1)) around = Array.isArray(around) ? around[at] : undefined;
    if (!Array.isArray(around) || around[last] !== "") {
      throw new TypeError(
        "The parser of a JSON answer's rows has to keep every list and the place of each of its items.",
      );
    }
    around[last] = values[index];
  }
  return list;
}
