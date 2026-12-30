/**
 * An answer's JSON as values with every digit of its numbers, and how many values it holds, known before one is made.
 *
 * `JSON.parse` rounds an integer past 2^53 without a word. The runtime hands each number's literal to a reviver, but one
 * that is told of every value takes three times the memory and twenty times as long: measured on Node 24, a list of
 * 990,000 numbers takes 97 MiB and 390 ms that way, and 29 MiB and 16 ms without one. So a text whose numbers all fit,
 * as nearly every one's do, is parsed without.
 */
import { doubleKeepsDigits, parseChangesNumber } from "./json-integers";

const QUOTE = 0x22;
const COMMA = 0x2c;
const ZERO = 0x30;
const NINE = 0x39;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

/** A number as the literal it was sent as. `JSON.stringify` writes it back unchanged. */
export interface RawNumber {
  readonly rawJSON: string;
}

/** The members of the runtime's `JSON` that the TypeScript library does not declare yet. */
const RAW = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  isRawJSON(value: unknown): value is RawNumber;
  parse(
    text: string,
    reviver: (name: string, value: unknown, context: { readonly source?: string }) => unknown,
  ): unknown;
};

/** Whether `value` is a number of a parsed text that is kept as its literal (`parseExact`). */
export const isRawNumber = (value: unknown): value is RawNumber => RAW.isRawJSON(value);

const isDigit = (code: number): boolean => code >= ZERO && code <= NINE;
const isSpace = (code: number): boolean => code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;

/** Where the string that opens at `start` ends: its closing quote, or the end of the text. */
function endOfString(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); end !== -1; end = text.indexOf('"', end + 1)) {
    let escapes = 0;
    while (text.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end;
  }
  return text.length;
}

/** The most a text may hold to be parsed. */
export interface JsonBounds {
  /** The most values, members and lists together. */
  readonly parts: number;
  /** The deepest nesting. */
  readonly depth: number;
  /**
   * The most lists and objects together, for an answer that may also hold millions of numbers in few lists, as vectors
   * do: a list or an object takes several times what a number in a list does. Without it `parts` alone bounds them.
   */
  readonly containers?: number;
}

export interface JsonSize {
  /** The text's values, members and lists together, up to the bound. */
  readonly parts: number;
  /** The lists and objects among them, up to the bound. */
  readonly containers: number;
  /** Which bound it is past, or undefined where it may be parsed. */
  readonly over: "parts" | "containers" | "depth" | undefined;
}

/**
 * How many parts an object with a member named by a number counts as beside its own. The runtime keeps such members in a
 * table, 350 bytes for the smallest where another small object takes 40.
 */
const TABLE_PARTS = 9;

/** The names JavaScript keeps in that table are the whole numbers up to this one, without a zero before them. */
const LAST_INDEX = 4_294_967_294;
const WHOLE = /^(?:0|[1-9]\d{0,9})$/;
/** The longest such a name can be written: each of ten digits as an escape. */
const LONGEST_INDEX = 60;

/** Whether the string between the quotes at `start` and `end` names a member, by a number. */
function namesIndex(text: string, start: number, end: number): boolean {
  const first = text.charCodeAt(start + 1);
  if ((!isDigit(first) && first !== BACKSLASH) || end - start - 1 > LONGEST_INDEX) return false;
  let next = end + 1;
  while (isSpace(text.charCodeAt(next))) next += 1;
  if (text.charCodeAt(next) !== COLON) return false;
  // Only a digit's own escape can make a name of digits, so no other has to be read.
  const name = text.slice(start + 1, end).replace(/\\u003([0-9])/g, "$1");
  return WHOLE.test(name) && Number(name) <= LAST_INDEX;
}

/**
 * What the JSON `text` holds, read no further than it takes to say that it is past `most`: what a parse of it takes goes
 * by how many parts it has rather than by how long it is, and one nested too deep cannot be parsed.
 */
export function jsonSize(text: string, most: JsonBounds): JsonSize {
  let parts = 0;
  let containers = 0;
  const mostContainers = most.containers ?? Number.POSITIVE_INFINITY;
  /** For each list and object that is open, whether it may still turn out to be an object that is kept in a table. */
  const open: boolean[] = [];
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === QUOTE) {
      const end = endOfString(text, at);
      if (open[open.length - 1] === true && namesIndex(text, at, end)) {
        open[open.length - 1] = false;
        parts += TABLE_PARTS;
      }
      at = end;
    } else if (code === LIST_CLOSES || code === OBJECT_CLOSES) {
      open.pop();
      continue;
    } else if (code === COMMA) parts += 1;
    else if (code === LIST_OPENS || code === OBJECT_OPENS) {
      parts += 1;
      containers += 1;
      open.push(code === OBJECT_OPENS);
    } else continue;
    if (parts > most.parts) return { parts, containers, over: "parts" };
    if (containers > mostContainers) return { parts, containers, over: "containers" };
    if (open.length > most.depth) return { parts, containers, over: "depth" };
  }
  return { parts, containers, over: undefined };
}

const INTEGER = /^-?\d+$/;

/** Whether a JavaScript number holds `literal`; an integer past 2^53 is never one, though some would survive. */
function numberHolds(literal: string): boolean {
  return INTEGER.test(literal) ? Number.isSafeInteger(Number(literal)) : doubleKeepsDigits(literal);
}

/**
 * The parse of `text`, each integer past 2^53 and each other number a double would change as a `RawNumber`. It throws a
 * SyntaxError where `JSON.parse` does, and a RangeError for a text with such a number that is nested some thousand levels
 * deep, which `jsonSize` says before.
 */
export function parseExact(text: string): unknown {
  if (!parseChangesNumber(text)) return JSON.parse(text) as unknown;
  return RAW.parse(text, (_name, value, { source }) =>
    typeof value === "number" && source !== undefined && !numberHolds(source) ? RAW.rawJSON(source) : value,
  );
}

/** Whether `value` holds a number kept as its literal. */
const holdsRawNumber = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (isRawNumber(value) || Object.values(value).some(holdsRawNumber));

/**
 * A copy of `value` with each kept number as the text of its digits. An object's copy begins as the parse of its names
 * alone, which has room for all of them at once (records.ts), and shares its texts with `value`.
 */
function copyWithTexts(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (isRawNumber(value)) return value.rawJSON;
  if (Array.isArray(value)) return value.map(copyWithTexts);
  const members = value as Record<string, unknown>;
  const names = JSON.stringify(members, function (this: unknown, _name, member: unknown) {
    return this === members ? null : member;
  });
  const copy = JSON.parse(names) as Record<string, unknown>;
  for (const name in copy) copy[name] = copyWithTexts(members[name]);
  return copy;
}

/**
 * `value` as a cell shows it, each number kept as its literal (`RawNumber`) as the text of that, or `value` itself where
 * it holds none.
 */
export function numbersAsTexts(value: unknown): unknown {
  return holdsRawNumber(value) ? copyWithTexts(value) : value;
}
