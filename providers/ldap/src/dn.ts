/**
 * Distinguished names in their written form (RFC 4514): read into their parts, and written again in one spelling that
 * every server of the protocol reads and that has no "/", so that a name can stand in a path of the key browser.
 */
import { elements } from "./ber";
import { BOUNDS } from "./bounds";

export interface NamePart {
  /** The attribute, as it was written. */
  readonly type: string;
  readonly value: Buffer;
}

/** One name of a distinguished name: one part, or several joined by "+". */
export type RelativeName = readonly NamePart[];

/** A text that is no distinguished name; `at` counts from 0. */
export class NotAName extends Error {
  constructor(
    sentence: string,
    readonly at: number,
  ) {
    super(sentence);
    this.name = "NotAName";
  }
}

const TYPE = /[ \r\n]*(?:[A-Za-z][A-Za-z0-9-]*|[0-9]+(?:\.[0-9]+)*)[ \r\n]*=[ \r\n]*/y;
const BYTES = /#(?:[0-9a-fA-F]{2})+[ \r\n]*/y;
const PAIR = /[0-9a-fA-F]{2}/y;
/** What ends a value: a further name, a further part, and the sign older texts separate names with. */
const ENDS = /[,+;]/;
const PLAIN = /[^\\,+; ]+/y;

/** The value a "#" form holds: the bytes inside of the element they write. */
function valueOfBytes(bytes: Buffer): Buffer {
  try {
    const [inside] = elements(bytes);
    return inside?.body ?? bytes;
  } catch {
    return bytes;
  }
}

/**
 * The names of `text`, the lowest first, as the text writes them.
 *
 * @throws {NotAName} With the place that cannot be read.
 */
export function parseDn(text: string): readonly RelativeName[] {
  const names: NamePart[][] = [];
  if (text === "") return names;
  if (text.length > BOUNDS.nameCharacters) {
    throw new NotAName("A name longer than 65,536 characters is not read.", BOUNDS.nameCharacters);
  }
  let at = 0;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0];
    at += found?.length ?? 0;
    return found;
  };

  function value(): Buffer {
    const written = match(BYTES);
    if (written !== undefined) return valueOfBytes(Buffer.from(written.slice(1).trim(), "hex"));
    if (text[at] === "#") throw new NotAName("Behind # stand pairs of hexadecimal digits.", at);
    if (text[at] === '"') {
      throw new NotAName('A name in quotation marks is not read. Write \\ before each of , + " \\ < > ; instead.', at);
    }
    const parts: Buffer[] = [];
    /** The blanks at the end, which are not of the value. */
    let blanks = 0;
    while (at < text.length && !ENDS.test(text[at] as string)) {
      const plain = match(PLAIN);
      if (plain !== undefined) {
        parts.push(Buffer.from(plain, "utf8"));
        blanks = 0;
      } else if (text[at] === " ") {
        parts.push(Buffer.from(" "));
        blanks += 1;
        at += 1;
      } else {
        // A backslash, before two digits for a byte or before the sign it stands for.
        at += 1;
        const pair = match(PAIR);
        if (pair !== undefined) parts.push(Buffer.from(pair, "hex"));
        else {
          if (at >= text.length) throw new NotAName("A backslash stands at the end.", at - 1);
          const sign = String.fromCodePoint(text.codePointAt(at) as number);
          parts.push(Buffer.from(sign, "utf8"));
          at += sign.length;
        }
        blanks = 0;
      }
    }
    return Buffer.concat(blanks === 0 ? parts : parts.slice(0, -blanks));
  }

  for (;;) {
    const name: NamePart[] = [];
    for (;;) {
      const began = at;
      const type = match(TYPE);
      if (type === undefined)
        throw new NotAName("Here a name begins with an attribute and =, such as ou=people.", began);
      name.push({ type: type.slice(0, type.indexOf("=")).trim(), value: value() });
      if (text[at] !== "+") break;
      at += 1;
    }
    names.push(name);
    if (at >= text.length) return names;
    at += 1;
  }
}

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");

/** `value` as it stands in a name. */
export function escapeValue(value: Buffer): string {
  const text = value.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(value)) return hex(value);
  const inside = text.replace(/[",+;<>\\=]/g, "\\$&").replace(/[\p{Cc}/]/gu, (sign) => hex(Buffer.from(sign, "utf8")));
  const first = /^[ #]/.test(text) ? "\\" : "";
  const last = text.length > 1 && text.endsWith(" ");
  return `${first}${last ? `${inside.slice(0, -1)}\\ ` : inside}`;
}

export function writeName(name: RelativeName): string {
  return name.map(({ type, value }) => `${type}=${escapeValue(value)}`).join("+");
}

export function writeDn(names: readonly RelativeName[]): string {
  return names.map(writeName).join(",");
}

const folded = (text: string): string => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Whether `name` is `other`. Names compare without case here, as the attributes that name entries do. */
export function sameName(name: readonly RelativeName[], other: readonly RelativeName[]): boolean {
  return name.length === other.length && folded(writeDn(name)) === folded(writeDn(other));
}

/** Whether `name` is `above` or stands below it. */
export function isWithin(name: readonly RelativeName[], above: readonly RelativeName[]): boolean {
  return name.length >= above.length && sameName(name.slice(name.length - above.length), above);
}
