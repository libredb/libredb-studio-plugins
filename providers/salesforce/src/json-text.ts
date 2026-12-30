/**
 * JSON read where it lies in its text, so that a record waits as the text Salesforce sent, and becomes values only as
 * its row is answered. A value takes many times its text.
 *
 * A number a double does not keep, such as 9223372036854775807, stays its digits as a text.
 */
import { parseChangesNumber } from "@libredb/provider-sdk/values";
import { pastString } from "./answer";

/** Where a value stands in the text it is read from. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

const SPACE = /[ \t\n\r]*/y;
const SCALAR = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/y;

const broken = (at: number): SyntaxError => new SyntaxError(`No JSON at ${at}`);

function pastSpace(text: string, at: number): number {
  SPACE.lastIndex = at;
  SPACE.test(text);
  return SPACE.lastIndex;
}

/** Index just past `sign`, which stands at `at` behind white space. */
function past(text: string, at: number, sign: string): number {
  const found = pastSpace(text, at);
  if (text[found] !== sign) throw broken(found);
  return found + 1;
}

/** Index just past the value that starts at `from`, of which only the strings and the brackets are read. */
function pastValue(text: string, from: number): number {
  const first = text[from];
  if (first !== "{" && first !== "[" && first !== '"') {
    SCALAR.lastIndex = from;
    if (!SCALAR.test(text)) throw broken(from);
    return SCALAR.lastIndex;
  }
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const sign = text[at];
    if (sign === '"') at = pastString(text, at) - 1;
    else if (sign === "{" || sign === "[") depth += 1;
    else if (sign === "}" || sign === "]") depth -= 1;
    if (depth === 0) return at + 1;
  }
  throw broken(text.length);
}

const isEnd = (text: string, at: number, closes: string): boolean => text[pastSpace(text, at)] === closes;

/** Each item of the list that opens at `from`, in its order. */
export function* itemsOf(text: string, from: number): Generator<Span> {
  let at = past(text, from, "[");
  if (isEnd(text, at, "]")) return;
  for (;;) {
    const start = pastSpace(text, at);
    const to = pastValue(text, start);
    yield { from: start, to };
    if (isEnd(text, to, "]")) return;
    at = past(text, to, ",");
  }
}

/** Each member of the object that opens at `from`, in its order. */
export function* membersOf(text: string, from: number): Generator<Span & { readonly key: string }> {
  let at = past(text, from, "{");
  if (isEnd(text, at, "}")) return;
  for (;;) {
    const quote = past(text, at, '"') - 1;
    const colon = pastString(text, quote);
    const start = pastSpace(text, past(text, colon, ":"));
    const to = pastValue(text, start);
    yield { key: JSON.parse(text.slice(quote, colon)) as string, from: start, to };
    if (isEnd(text, to, "}")) return;
    at = past(text, to, ",");
  }
}

/** The value of a text that is neither a list nor an object. */
export function scalarOf(text: string): string | number | boolean | null {
  const first = text.charCodeAt(0);
  const isNumber = first === 0x2d || (first >= 0x30 && first <= 0x39);
  if (isNumber && parseChangesNumber(text)) return text;
  return JSON.parse(text) as string | number | boolean | null;
}

export type Members = readonly (readonly [key: string, value: unknown])[];

/** The value of a list or an object, each object as `made` of its members. It is read once, however deep it nests. */
export function valueOf(text: string, made: (members: Members) => unknown): unknown {
  let at = 0;
  const separated = (closes: string): boolean => {
    at = pastSpace(text, at);
    if (text[at] === closes) {
      at += 1;
      return false;
    }
    at = past(text, at, ",");
    return true;
  };
  const read = (): unknown => {
    at = pastSpace(text, at);
    const start = at;
    if (text[at] === "[") {
      const items: unknown[] = [];
      at += 1;
      if (isEnd(text, at, "]")) at = pastSpace(text, at) + 1;
      else
        do items.push(read());
        while (separated("]"));
      return items;
    }
    if (text[at] !== "{") {
      at = pastValue(text, start);
      return scalarOf(text.slice(start, at));
    }
    const entries: (readonly [string, unknown])[] = [];
    at += 1;
    if (isEnd(text, at, "}")) {
      at = pastSpace(text, at) + 1;
      return made([]);
    }
    do {
      const quote = past(text, at, '"') - 1;
      at = pastString(text, quote);
      const key = JSON.parse(text.slice(quote, at)) as string;
      at = past(text, at, ":");
      entries.push([key, read()]);
    } while (separated("}"));
    return made(entries);
  };
  const value = read();
  if (pastSpace(text, at) !== text.length) throw broken(at);
  return value;
}
