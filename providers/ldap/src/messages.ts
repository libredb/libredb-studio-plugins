/**
 * What a server answers, read from the bytes of one message. An attribute that holds password data is let go here, so
 * no other module sees a value of one.
 */
import { bodyOf, type Element, elements, fewElements, numberOf, TAG } from "./ber";
import { BOUNDS } from "./bounds";
import { isClosed } from "./closed";
import { notLdap, tooLarge } from "./errors";
import { PAGED_RESULTS } from "./requests";

export interface Attribute {
  /** As the server wrote it, with its options. */
  readonly name: string;
  readonly values: readonly Buffer[];
}

export interface Entry {
  readonly dn: string;
  readonly attributes: readonly Attribute[];
  /** The attributes that came and hold password data, by name. */
  readonly withheld: readonly string[];
  /** About what it takes in memory. */
  readonly weight: number;
}

export interface Result {
  readonly code: number;
  /** The part of the base that the server found. */
  readonly matched: string;
  readonly text: string;
  readonly referrals: readonly string[];
  /** What the next page is asked for with: undefined where the server did not page, empty after the last page. */
  readonly cookie?: Buffer;
  /** The name and the value of an extended result. */
  readonly name?: string;
  readonly value?: string;
}

export type Message = { readonly id: number } & (
  | { readonly kind: "entry"; readonly entry: Entry }
  | { readonly kind: "reference"; readonly addresses: readonly string[] }
  | { readonly kind: "bound" | "done" | "extended"; readonly result: Result }
  | { readonly kind: "intermediate" }
);

const RESULT_KINDS: Readonly<Record<number, "bound" | "done" | "extended">> = Object.freeze({
  0x61: "bound",
  0x65: "done",
  0x78: "extended",
});
const ENTRY = 0x64;
const REFERENCE = 0x73;
const INTERMEDIATE = 0x79;
const CONTROLS = 0xa0;
const REFERRALS = 0xa3;
const EXTENDED_NAME = 0x8a;
const EXTENDED_VALUE = 0x8b;

/** About what an entry, an attribute or a value takes beside its bytes. */
export const PART_WEIGHT = 200;
/** The parts of a result, with room for some the protocol does not have yet, and of a control. */
const RESULT_PARTS = 16;
const CONTROL_PARTS = 3;
/** The addresses that are kept of one part on another server: each leads to it, and one is shown. */
const ADDRESSES = 8;

const TOO_LONG =
  "An entry holds more than 200,000 values. Name the attributes to read, without the one that is so long.";

const textOf = (found: Element | undefined): string => bodyOf(found, TAG.octets).toString("utf8");

function addressesOf(body: Buffer): readonly string[] {
  const addresses: string[] = [];
  for (const each of elements(body)) {
    if (addresses.length === ADDRESSES) break;
    addresses.push(textOf(each));
  }
  return addresses;
}

function entryOf(body: Buffer): Entry {
  const [dn, list] = fewElements(body, 2);
  const attributes: Attribute[] = [];
  /** The values by the name of their attribute, since a server may send one attribute in several parts. */
  const byName = new Map<string, Buffer[]>();
  const withheld: string[] = [];
  let count = 0;
  let named = 0;
  for (const each of elements(bodyOf(list, TAG.sequence))) {
    const [described, set] = elements(bodyOf(each, TAG.sequence));
    const name = textOf(described);
    const held = bodyOf(set, TAG.set);
    named += 1;
    if (named > BOUNDS.entryValues) throw tooLarge(TOO_LONG);
    if (isClosed(name)) {
      withheld.push(name);
      continue;
    }
    const key = name.toLowerCase();
    const values = byName.get(key) ?? [];
    if (!byName.has(key)) {
      byName.set(key, values);
      attributes.push({ name, values });
    }
    for (const value of elements(held)) {
      count += 1;
      if (count > BOUNDS.entryValues) {
        throw tooLarge(TOO_LONG);
      }
      values.push(bodyOf(value, TAG.octets));
    }
  }
  return { dn: textOf(dn), attributes, withheld, weight: body.length + (1 + named + count) * PART_WEIGHT };
}

/** What the server states to go on with, from the controls of a message. */
function cookieOf(controls: Element | undefined): Buffer | undefined {
  if (controls?.tag !== CONTROLS) return undefined;
  for (const control of elements(controls.body)) {
    const [type, ...parts] = fewElements(bodyOf(control, TAG.sequence), CONTROL_PARTS);
    if (textOf(type) !== PAGED_RESULTS) continue;
    const value = bodyOf(
      parts.find(({ tag }) => tag === TAG.octets),
      TAG.octets,
    );
    const [inside] = elements(value);
    const [, cookie] = elements(bodyOf(inside, TAG.sequence));
    // A copy: the cookie outlives the answer, whose bytes it would otherwise hold.
    return Buffer.from(bodyOf(cookie, TAG.octets));
  }
  return undefined;
}

function resultOf(body: Buffer, controls: Element | undefined): Result {
  const [code, matched, text, ...rest] = fewElements(body, RESULT_PARTS);
  const cookie = cookieOf(controls);
  const named = (tag: number): string | undefined => rest.find((each) => each.tag === tag)?.body.toString("utf8");
  const referrals = rest.find(({ tag }) => tag === REFERRALS);
  const [name, value] = [named(EXTENDED_NAME), named(EXTENDED_VALUE)];
  return {
    code: numberOf(bodyOf(code, TAG.enumerated)),
    matched: textOf(matched),
    text: textOf(text),
    referrals: referrals === undefined ? [] : addressesOf(referrals.body),
    ...(cookie === undefined ? {} : { cookie }),
    ...(name === undefined ? {} : { name }),
    ...(value === undefined ? {} : { value }),
  };
}

/** The message `bytes` holds, which is one whole element. */
export function readMessage(bytes: Buffer): Message {
  const [whole] = elements(bytes);
  const [number, operation, controls] = elements(bodyOf(whole, TAG.sequence));
  const id = numberOf(bodyOf(number, TAG.integer));
  if (operation === undefined) throw notLdap();
  const { tag, body } = operation;
  if (tag === ENTRY) return { id, kind: "entry", entry: entryOf(body) };
  if (tag === REFERENCE) return { id, kind: "reference", addresses: addressesOf(body) };
  if (tag === INTERMEDIATE) return { id, kind: "intermediate" };
  const kind = RESULT_KINDS[tag];
  if (kind === undefined) throw notLdap();
  return { id, kind, result: resultOf(body, controls) };
}
