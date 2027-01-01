/**
 * The Basic Encoding Rules as LDAP uses them (RFC 4511, section 5.1): tags of one byte, lengths in the definite form.
 * What is read here comes from a server, so each element is checked against the end of the one around it.
 */
import { notLdap } from "./errors";

export const TAG = Object.freeze({
  boolean: 0x01,
  integer: 0x02,
  octets: 0x04,
  enumerated: 0x0a,
  sequence: 0x30,
  set: 0x31,
});

// ---------- writing ----------

function lengthOf(count: number): Buffer {
  if (count < 0x80) return Buffer.from([count]);
  const bytes: number[] = [];
  for (let left = count; left > 0; left = Math.floor(left / 256)) bytes.unshift(left % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function element(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthOf(body.length), body]);
}

/** A whole number from 0. */
export function integer(value: number, tag: number = TAG.integer): Buffer {
  const bytes: number[] = [];
  let left = value;
  do {
    bytes.unshift(left % 256);
    left = Math.floor(left / 256);
  } while (left > 0);
  // A first bit that is set would make the number a negative one.
  if ((bytes[0] as number) >= 0x80) bytes.unshift(0);
  return element(tag, Buffer.from(bytes));
}

export function octets(value: string | Buffer, tag: number = TAG.octets): Buffer {
  return element(tag, typeof value === "string" ? Buffer.from(value, "utf8") : value);
}

export function boolean(value: boolean, tag: number = TAG.boolean): Buffer {
  return element(tag, Buffer.from([value ? 0xff : 0x00]));
}

// ---------- reading ----------

/** How many bytes the element that begins at `at` takes, header included, or undefined where its header is not whole. */
export function sizeAt(bytes: Buffer, at: number): { readonly header: number; readonly whole: number } | undefined {
  if (at + 2 > bytes.length) return undefined;
  if (((bytes[at] as number) & 0x1f) === 0x1f) throw notLdap();
  const first = bytes[at + 1] as number;
  if (first < 0x80) return { header: 2, whole: 2 + first };
  const count = first & 0x7f;
  if (count === 0 || count > 4) throw notLdap();
  if (at + 2 + count > bytes.length) return undefined;
  return { header: 2 + count, whole: 2 + count + bytes.readUIntBE(at + 2, count) };
}

export interface Element {
  readonly tag: number;
  readonly body: Buffer;
}

/** The elements `bytes` holds, one after the other, each made only when it is asked for. */
export function* elements(bytes: Buffer): Generator<Element> {
  for (let at = 0; at < bytes.length;) {
    const size = sizeAt(bytes, at);
    if (size === undefined || at + size.whole > bytes.length) throw notLdap();
    yield { tag: bytes[at] as number, body: bytes.subarray(at + size.header, at + size.whole) };
    at += size.whole;
  }
}

/** The elements of `bytes`, of which there may be `most`. One more is refused before anything is kept of the rest. */
export function fewElements(bytes: Buffer, most: number): readonly Element[] {
  const few: Element[] = [];
  for (const each of elements(bytes)) {
    if (few.length === most) throw notLdap();
    few.push(each);
  }
  return few;
}

/** The body of `found`, which has to be there with `tag`. */
export function bodyOf(found: Element | undefined, tag: number): Buffer {
  if (found?.tag !== tag) throw notLdap();
  return found.body;
}

/** A number of one to four bytes, which is what the numbers of LDAP need. */
export function numberOf(body: Buffer): number {
  if (body.length === 0 || body.length > 4) throw notLdap();
  return body.readIntBE(0, body.length);
}
