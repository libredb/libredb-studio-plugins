/**
 * Search filters in their written form (RFC 4515), read into the bytes that are sent (RFC 4511, section 4.5.1.7).
 *
 * Each item names the attribute it asks for, by its name, so that one that holds password data is refused wherever it
 * stands. A form that asks for no attribute, or for one by its number, is refused as such.
 */
import { boolean, element, octets, TAG } from "./ber";
import { BOUNDS } from "./bounds";
import { closedName, isClosed } from "./closed";

/** A text that is no filter of this editor; `at` counts from 0. */
export class NotAFilter extends Error {
  constructor(
    sentence: string,
    readonly at: number,
  ) {
    super(sentence);
    this.name = "NotAFilter";
  }
}

export interface Filter {
  readonly bytes: Buffer;
  /** The attributes its items ask for, as written, without their options. */
  readonly attributes: readonly string[];
  /** Those of them that are asked for a part of a value. */
  readonly inParts: readonly string[];
}

const AND = 0xa0;
const OR = 0xa1;
const NOT = 0xa2;
const EQUAL = 0xa3;
const PARTS = 0xa4;
const AT_LEAST = 0xa5;
const AT_MOST = 0xa6;
const PRESENT = 0x87;
const ABOUT = 0xa8;
const RULED = 0xa9;
const [FIRST, MIDDLE, LAST] = [0x80, 0x81, 0x82];
const [RULE, RULED_ATTRIBUTE, RULED_VALUE, RULED_NAMES] = [0x81, 0x82, 0x83, 0x84];

const COMPARED: Readonly<Record<string, number>> = Object.freeze({ "~": ABOUT, ">": AT_LEAST, "<": AT_MOST });

const NAME = /^[A-Za-z][A-Za-z0-9-]*(?:;[A-Za-z0-9-]+)*$/;
const NUMBER = /^(?:[oO][iI][dD]\.)?[0-9]+(?:\.[0-9]+)*(?:;|$)/;
const RULE_NAME = /^(?:[A-Za-z][A-Za-z0-9-]*|[0-9]+(?:\.[0-9]+)*)$/;

export const BY_NAME = "Write the attribute by its name.";

/** Why an attribute that is written well is not asked for, or undefined where it may be. */
export function closedRefusal(name: string): string | undefined {
  return isClosed(name) ? `${closedName(name) ?? name} holds password data, which is not read here.` : undefined;
}

/** The entries that have `attribute`, whatever its values. */
export const present = (attribute: string): Buffer => octets(attribute, PRESENT);

export const equals = (attribute: string, value: string): Buffer => element(EQUAL, octets(attribute), octets(value));

/** The entries where a value of `attribute` begins with `value`. */
export const beginsWith = (attribute: string, value: Buffer): Buffer =>
  element(PARTS, octets(attribute), element(TAG.sequence, octets(value, FIRST)));

/** What a search asks for where no filter is written: every entry has an object class. */
export const EVERY_ENTRY: Filter = Object.freeze({
  bytes: present("objectClass"),
  attributes: Object.freeze([]),
  inParts: Object.freeze([]),
});

/**
 * @throws {NotAFilter} With the place that cannot be read, or that asks for what is not read here.
 */
export function readFilter(written: string): Filter {
  // The outer parentheses may be left out, as the tool allows.
  const added = written.trimStart().startsWith("(") ? 0 : 1;
  const text = added === 1 ? `(${written})` : written;
  const attributes = new Set<string>();
  const inParts = new Set<string>();
  let items = 0;
  let at = 0;

  function refuse(sentence: string, place = at): never {
    throw new NotAFilter(sentence, Math.min(Math.max(0, place - added), written.length));
  }

  function valueOf(from: number, to: number): Buffer {
    const parts: Buffer[] = [];
    for (let next = from; next < to;) {
      const sign = text.indexOf("\\", next);
      const end = sign === -1 || sign > to ? to : sign;
      if (end > next) parts.push(Buffer.from(text.slice(next, end), "utf8"));
      if (end === to) break;
      const pair = text.slice(end + 1, Math.min(end + 3, to));
      if (!/^[0-9a-fA-F]{2}$/.test(pair)) {
        refuse("In a filter two hexadecimal digits stand behind a backslash, such as \\2a for a star.", end);
      }
      parts.push(Buffer.from(pair, "hex"));
      next = end + 3;
    }
    return Buffer.concat(parts);
  }

  /** The attribute written from `from` to `to`, checked. */
  function attributeAt(from: number, to: number): string {
    const name = text.slice(from, to);
    if (NUMBER.test(name)) refuse(BY_NAME, from);
    if (!NAME.test(name)) refuse("Here an attribute stands, such as cn, and behind it = and a value.", from);
    const closed = closedRefusal(name);
    if (closed !== undefined) refuse(closed, from);
    attributes.add(name.split(";", 1)[0] as string);
    return name;
  }

  function ruled(from: number, colon: number, equal: number, to: number): Buffer {
    if (colon === from) refuse("An item names its attribute before the first colon.", from);
    const name = attributeAt(from, colon);
    // The last colon stands before the =.
    const parts = text
      .slice(colon + 1, equal)
      .split(":")
      .slice(0, -1);
    const inNames = parts[0]?.toLowerCase() === "dn";
    const [rule, ...rest] = inNames ? parts.slice(1) : parts;
    if (rest.length > 0 || (rule !== undefined && !RULE_NAME.test(rule))) {
      refuse("Between the attribute and := stand dn and one matching rule at most.", colon);
    }
    return element(
      RULED,
      ...(rule === undefined ? [] : [octets(rule, RULE)]),
      octets(name, RULED_ATTRIBUTE),
      octets(valueOf(equal + 1, to), RULED_VALUE),
      ...(inNames ? [boolean(true, RULED_NAMES)] : []),
    );
  }

  function item(from: number, to: number): Buffer {
    const equal = text.indexOf("=", from);
    if (equal === -1 || equal >= to) refuse("Here an attribute stands, such as cn, and behind it = and a value.", from);
    const colon = text.indexOf(":", from);
    if (colon !== -1 && colon < equal) {
      if (text[equal - 1] !== ":") refuse("Behind the attribute stands :=.", colon);
      return ruled(from, colon, equal, to);
    }
    const compared = COMPARED[text[equal - 1] as string];
    const star = text.indexOf("*", equal);
    const hasStar = star !== -1 && star < to;
    if (compared !== undefined) {
      const name = attributeAt(from, equal - 1);
      if (hasStar) refuse("A star stands for any text only behind = alone. Write \\2a for the star itself.", star);
      return element(compared, octets(name), octets(valueOf(equal + 1, to)));
    }
    const name = attributeAt(from, equal);
    if (!hasStar) return element(EQUAL, octets(name), octets(valueOf(equal + 1, to)));
    if (to - equal === 2) return present(name);
    inParts.add(name.split(";", 1)[0] as string);
    const parts: Buffer[] = [];
    for (let begin = equal + 1; begin <= to;) {
      const next = text.indexOf("*", begin);
      const end = next === -1 || next >= to ? to : next;
      const place = begin === equal + 1 ? FIRST : end === to ? LAST : MIDDLE;
      if (end > begin) parts.push(octets(valueOf(begin, end), place));
      begin = end + 1;
    }
    if (parts.length === 0) refuse("Write one star alone for any value.", star);
    return element(PARTS, octets(name), element(TAG.sequence, ...parts));
  }

  const skipBlanks = (): void => {
    while (/\s/.test(text[at] ?? "")) at += 1;
  };

  function one(depth: number): Buffer {
    if (depth > BOUNDS.filterDepth) refuse("This filter is nested more than 64 deep.");
    if (text[at] !== "(") refuse("Here a ( begins a filter.");
    at += 1;
    const sign = text[at];
    let bytes: Buffer;
    if (sign === "&" || sign === "|" || sign === "!") {
      const began = at;
      at += 1;
      skipBlanks();
      const inside: Buffer[] = [];
      const most = sign === "!" ? 1 : Number.POSITIVE_INFINITY;
      while (text[at] === "(" && inside.length < most) {
        inside.push(one(depth + 1));
        skipBlanks();
      }
      if (inside.length === 0) {
        refuse(
          sign === "!"
            ? "Behind ! stands one filter in parentheses."
            : "An empty & or | is not taken alike by all servers. Write a filter in parentheses behind it.",
          began,
        );
      }
      bytes = element(sign === "&" ? AND : sign === "|" ? OR : NOT, ...inside);
    } else {
      items += 1;
      if (items > BOUNDS.filterItems) refuse("This filter has more than 1,000 items.");
      const from = at;
      while (at < text.length && text[at] !== "(" && text[at] !== ")") at += 1;
      if (text[at] === "(") refuse("Inside of a value a parenthesis is written \\28 or \\29.");
      bytes = item(from, at);
    }
    if (text[at] !== ")") refuse("Here a ) is missing.");
    at += 1;
    return bytes;
  }

  skipBlanks();
  const bytes = one(1);
  skipBlanks();
  if (at !== text.length) refuse("Something stands behind the end of the filter.");
  return { bytes, attributes: [...attributes], inParts: [...inParts] };
}
