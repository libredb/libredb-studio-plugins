/**
 * The elements of a BSON document, found by the lengths its types state and with no value made of any, so that a
 * document can wait as the bytes the server sent: what a value takes of memory goes by its items and can be 30 times
 * its bytes. Every value is read by the driver; what is known here is only where one ends (bsonspec.org, version 1.1).
 */
import * as mongodbDriver from "mongodb";

/** The element types whose value holds elements itself. */
export const OBJECT = 0x03;
export const LIST = 0x04;
const CODE_WITH_SCOPE = 0x0f;

export const STRING = 0x02;
const BINARY = 0x05;
export const UNDEFINED = 0x06;
export const BOOLEAN = 0x08;

const DOLLAR = 0x24;
const ZERO = 0x30;

export const holdsElements = (type: number): boolean => type === OBJECT || type === LIST || type === CODE_WITH_SCOPE;

const int32 = (bytes: Uint8Array, at: number): number =>
  bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);

/** The place after the zero byte that ends the text beginning at `at`: a name, or a part of a regular expression. */
function afterZero(bytes: Uint8Array, at: number): number {
  let end = at;
  while (bytes[end]! > 0) end += 1;
  return end + 1;
}

/** Where the scope of the JavaScript code at `value` begins, after the length of both, the code's own and the code. */
export const scopeOf = (bytes: Uint8Array, value: number): number => value + 8 + int32(bytes, value + 4);

/** Where the value of `type` that begins at `value` ends, or NaN for a type BSON does not have. */
function valueEnd(bytes: Uint8Array, type: number, value: number): number {
  switch (type) {
    case UNDEFINED:
    case 0x0a: // null
    case 0x7f: // the largest key
    case 0xff: // the smallest key
      return value;
    case BOOLEAN:
      return value + 1;
    case 0x10: // a 32-bit integer
      return value + 4;
    case 0x01: // a double
    case 0x09: // a date
    case 0x11: // a timestamp
    case 0x12: // a 64-bit integer
      return value + 8;
    case 0x07: // an ObjectId
      return value + 12;
    case 0x13: // a decimal
      return value + 16;
    case STRING:
    case 0x0d: // JavaScript code
    case 0x0e: // a symbol
      return value + 4 + int32(bytes, value);
    case BINARY: // its subtype after its length
      return value + 5 + int32(bytes, value);
    case 0x0c: // a pointer: a string and an ObjectId
      return value + 16 + int32(bytes, value);
    case OBJECT:
    case LIST:
    case CODE_WITH_SCOPE:
      return value + int32(bytes, value);
    case 0x0b: // a regular expression: its pattern and its options
      return afterZero(bytes, afterZero(bytes, value));
    default:
      return Number.NaN;
  }
}

/** Where the value of the element at `at` begins, and where the element after it does. */
export function elementAt(bytes: Uint8Array, at: number): { readonly value: number; readonly next: number } {
  const value = afterZero(bytes, at + 1);
  return { value, next: valueEnd(bytes, bytes[at]!, value) };
}

/** One element: its type, and where it, its value and the element after it begin. */
type ElementVisitor = (type: number, at: number, value: number, next: number) => boolean | void;

/**
 * Hands each element of the document or list that begins at `start` to `visit`, until that answers false. It answers
 * whether they were all there are and end where the document says it does.
 */
export function eachElement(bytes: Uint8Array, start: number, visit: ElementVisitor): boolean {
  const end = start + int32(bytes, start) - 1;
  let at = start + 4;
  while (at < end) {
    const type = bytes[at]!;
    const value = afterZero(bytes, at + 1);
    const next = valueEnd(bytes, type, value);
    if (!(next > at && next <= end) || visit(type, at, value, next) === false) return false;
    at = next;
  }
  return at === end && bytes[end] === 0;
}

/** The number the name between `from` and `to` is where JavaScript takes it for the place in a list, or -1. */
function placeOf(bytes: Uint8Array, from: number, to: number): number {
  if (to === from || (bytes[from] === ZERO && to - from > 1)) return -1;
  let place = 0;
  for (let at = from; at < to; at += 1) {
    const digit = bytes[at]! - ZERO;
    if (digit < 0 || digit > 9) return -1;
    place = place * 10 + digit;
  }
  return place;
}

/**
 * How many items a document counts for beside its keys, `places` being those of them that are numbers.
 *
 * V8 holds the values of such keys in a list from 0 on, half as long again as the largest key and 16 more, and leaves
 * it for a table only where a key lies 1,024 or more past its end or the list would have over 5,000 places. So
 * `{"1000":1}` takes 12 KB as the driver makes it, where one with a name for its key takes 64 bytes (MEASURED 2026-12-29
 * under Node.js 24.24; less under Bun). The one it is shown as takes 200 (`compactRecord`), and an item is reckoned to
 * take 349 bytes at the most (`ROW_MAX_PARTS`).
 */
function itemsForPlaces(places: number[]): number {
  let slots = 0;
  for (const place of places.toSorted((a, b) => a - b)) {
    if (place < slots) continue;
    const grown = place + 1 + ((place + 1) >> 1) + 16;
    if (place - slots >= 1_024 || grown > 5_000) return 0;
    slots = grown;
  }
  return Math.ceil((8 * slots) / 349);
}

/** What a document is, told by its bytes: both NaN where they do not hold together. */
export interface DocumentSize {
  /** How many fields it has. */
  readonly members: number;
  /**
   * How many items its fields hold: each member of a list, each key of a document and each empty one, at any depth. A
   * binary value counts for two, since a UUID and its text take 530 bytes, and a key that is a number for more.
   */
  readonly items: number;
}

/**
 * The items of the document or list that begins at `start`, one where it is empty. Every document of a result is
 * counted, so this walks the elements itself, which is faster than a visitor (`eachElement`) for each document in it.
 */
function itemsFrom(bytes: Uint8Array, start: number, isList: boolean): number {
  const end = start + int32(bytes, start) - 1;
  let items = 0;
  let places: number[] | undefined;
  let at = start + 4;
  while (at < end) {
    const value = afterZero(bytes, at + 1);
    const type = bytes[at]!;
    const next = valueEnd(bytes, type, value);
    if (!(next > at && next <= end)) return Number.NaN;
    items += 1 + itemsOfValue(bytes, type, value, next);
    const place = isList ? -1 : placeOf(bytes, at + 1, value - 1);
    if (place >= 0) (places ??= []).push(place);
    at = next;
  }
  if (at !== end || bytes[end] !== 0) return Number.NaN;
  return places === undefined ? Math.max(items, 1) : items + itemsForPlaces(places);
}

/** The items that the value of `type` from `value` to `next` counts for beside itself. */
function itemsOfValue(bytes: Uint8Array, type: number, value: number, next: number): number {
  if (type === BINARY) return 1;
  if (!holdsElements(type)) return 0;
  const inner = type === CODE_WITH_SCOPE ? scopeOf(bytes, value) : value;
  return inner + int32(bytes, inner) === next ? itemsFrom(bytes, inner, type === LIST) : Number.NaN;
}

/** The size of `document`. */
export function sizeOf(document: Uint8Array): DocumentSize {
  let members = 0;
  let items = 0;
  const places: number[] = [];
  const isWhole = eachElement(document, 0, (type, at, value, next) => {
    members += 1;
    items += itemsOfValue(document, type, value, next);
    const place = placeOf(document, at + 1, value - 1);
    if (place >= 0) places.push(place);
  });
  if (!isWhole || Number.isNaN(items)) return { members: Number.NaN, items: Number.NaN };
  return { members, items: items + itemsForPlaces(places) };
}

/** The name of the element at `at`, whose value begins at `value`, as the driver reads it. */
export function nameOf(bytes: Uint8Array, at: number, value: number): string {
  return mongodbDriver.BSON.ByteUtils.fromUTF8(bytes, at + 1, value - 1, false);
}

/** Whether the name of the element at `at` begins with a dollar sign, as those of a reference do. */
export const hasDollarName = (bytes: Uint8Array, at: number): boolean => bytes[at + 1] === DOLLAR;

/** The BSON document of the elements that `parts` are the bytes of. */
export function documentOf(...parts: readonly Uint8Array[]): Uint8Array {
  const document = Buffer.allocUnsafe(parts.reduce((sum, { byteLength }) => sum + byteLength, 5));
  let at = document.writeInt32LE(document.byteLength);
  for (const part of parts) {
    document.set(part, at);
    at += part.byteLength;
  }
  document[at] = 0;
  return document;
}
