/**
 * The three encodings a CUBRID database stores its text in, both ways, as the field Text encoding names them.
 *
 * Bytes that are no text of the encoding become U+FFFD, so one broken value never fails a result. The other way nothing
 * is replaced: a character the encoding does not have would be stored as another one without a word, so a text with one
 * is not encoded at all.
 */

export const TEXT_ENCODINGS = Object.freeze(["utf-8", "iso-8859-1", "euc-kr"] as const);
export type TextEncoding = (typeof TEXT_ENCODINGS)[number];

export interface Charset {
  readonly name: TextEncoding;
  decode(bytes: Buffer): string;
  /** The bytes of `text`, or undefined where it holds a character the encoding does not have. */
  encode(text: string): Buffer | undefined;
}

const UTF_8: Charset = Object.freeze({
  name: "utf-8",
  decode: (bytes: Buffer) => bytes.toString("utf8"),
  // Half of a surrogate pair has no UTF-8.
  encode: (text: string) => (text.isWellFormed() ? Buffer.from(text, "utf8") : undefined),
});

const BEYOND_LATIN_1 = /[^\u0000-\u00ff]/;

/** Byte by byte: the platform's own decoder of this name reads the bytes from 0x80 to 0x9f as windows-1252 does. */
const LATIN_1: Charset = Object.freeze({
  name: "iso-8859-1",
  decode: (bytes: Buffer) => bytes.toString("latin1"),
  encode: (text: string) => (BEYOND_LATIN_1.test(text) ? undefined : Buffer.from(text, "latin1")),
});

const REPLACEMENT = "\ufffd";
/** The first and the last byte of both halves of a character of two bytes. */
const [FIRST, LAST] = [0xa1, 0xfe];
const SIDE = LAST - FIRST + 1;

interface Plane {
  readonly characters: readonly string[];
  readonly places: ReadonlyMap<string, number>;
}
let plane: Plane | undefined;

/** What the two runtimes do not agree on within the plane: two characters KS X 1001 got later, which Node lacks. */
const LATER: ReadonlyMap<number, string> = new Map([
  [0xa2e6, "\u20ac"],
  [0xa2e7, "\u00ae"],
]);
/** The rows for characters of one's own, which Node answers from this area and Bun as unknown. */
const PRIVATE_USE = /[\ue000-\uf8ff]/;

/**
 * The 94 by 94 characters of two bytes, the same on Node and on Bun. The platform's decoder also reads pairs outside
 * this plane, which are the wider code page of Windows and no EUC-KR.
 */
function eucKrPlane(): Plane {
  if (plane !== undefined) return plane;
  const decoder = new TextDecoder("euc-kr");
  const characters: string[] = [];
  const places = new Map<string, number>();
  for (let place = 0; place < SIDE * SIDE; place++) {
    const [lead, trail] = [FIRST + Math.floor(place / SIDE), FIRST + (place % SIDE)];
    const text = LATER.get(lead * 256 + trail) ?? decoder.decode(Uint8Array.of(lead, trail));
    const character = text.length === 1 && !PRIVATE_USE.test(text) ? text : REPLACEMENT;
    characters.push(character);
    if (character !== REPLACEMENT) places.set(character, place);
  }
  plane = { characters, places };
  return plane;
}

const isHalf = (byte: number | undefined): byte is number => byte !== undefined && byte >= FIRST && byte <= LAST;
const BEYOND_ASCII = /[^\u0000-\u007f]/;

const EUC_KR: Charset = Object.freeze({
  name: "euc-kr",
  decode(bytes: Buffer): string {
    if (bytes.every((byte) => byte < 0x80)) return bytes.toString("latin1");
    const { characters } = eucKrPlane();
    // Every character is one unit of UTF-16. A text put together one by one would take 40 times its bytes.
    const units = Buffer.allocUnsafe(bytes.length * 2);
    let to = 0;
    for (let at = 0; at < bytes.length; at++) {
      const [lead, trail] = [bytes[at] as number, bytes[at + 1]];
      let unit = lead;
      if (isHalf(lead) && isHalf(trail)) {
        unit = (characters[(lead - FIRST) * SIDE + trail - FIRST] as string).charCodeAt(0);
        at += 1;
      } else if (lead >= 0x80) unit = REPLACEMENT.charCodeAt(0);
      to = units.writeUInt16LE(unit, to);
    }
    return units.toString("utf16le", 0, to);
  },
  encode(text: string): Buffer | undefined {
    if (!BEYOND_ASCII.test(text)) return Buffer.from(text, "latin1");
    const { places } = eucKrPlane();
    const bytes = Buffer.allocUnsafe(text.length * 2);
    let to = 0;
    for (const character of text) {
      const code = character.charCodeAt(0);
      if (code < 0x80) {
        bytes[to++] = code;
        continue;
      }
      const place = places.get(character);
      if (place === undefined) return undefined;
      bytes[to++] = FIRST + Math.floor(place / SIDE);
      bytes[to++] = FIRST + (place % SIDE);
    }
    return bytes.subarray(0, to);
  },
});

const CHARSETS: Readonly<Record<TextEncoding, Charset>> = Object.freeze({
  "utf-8": UTF_8,
  "iso-8859-1": LATIN_1,
  "euc-kr": EUC_KR,
});

export function charsetOf(name: TextEncoding): Charset {
  return CHARSETS[name];
}
