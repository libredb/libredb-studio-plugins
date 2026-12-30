/**
 * A text of the editor as the server reads it: its words, names, texts, numbers and signs, without white space and
 * comments, and how many statements it holds.
 *
 * What the server and this reader could read differently is refused: a sign that cannot be seen, some of which are white
 * space to the server, a quote or a comment without its end, a `$` beside a letter outside of ASCII, a `#` or an `@` in
 * front of a quote, which the server takes for a letter there, and a binary value that holds more than hexadecimal
 * digits, the one text in which the server takes a backslash for an escape. The operator `@@` is one only with a space
 * behind it: the server takes any other sign there into it. A statement that begins with TQL has no end of its own:
 * everything behind it is PromQL, a `;` too.
 */
import { type GreptimedbError, refusedBeforeSend } from "./errors";

/** The kinds of what a text is made of. */
export const WORD = 1;
/** A name in quotes. */
export const NAME = 2;
/** A text in quotes or between two marks of `$`. */
export const TEXT = 3;
/** The digits a number begins with: what follows them directly, as in `1e5`, is a word. */
export const NUMBER = 4;
/** One sign, such as a bracket. */
export const SIGN = 5;

export interface Pieces {
  readonly text: string;
  readonly kinds: readonly number[];
  readonly starts: readonly number[];
  readonly ends: readonly number[];
  /** How many statements the text holds; an empty one is none. */
  readonly statements: number;
  /** Whether the first statement is one of TQL, which is read up to the end of its first brackets. */
  readonly isTql: boolean;
}

/** The bare word at `at` in capitals, or an empty text where none stands there. */
export const wordAt = ({ text, kinds, starts, ends }: Pieces, at: number): string =>
  kinds[at] === WORD ? text.slice(starts[at], ends[at]).toUpperCase() : "";

const SPACE = /[ \t\n\r]+/y;
const FIRST = /[A-Za-z_]|[#@](?=\w)|[^\0-\x7f\p{Z}\p{Cf}\p{Cc}]/uy;
const REST = /(?:[\w#@$]|[^\0-\x7f\p{Z}\p{Cf}\p{Cc}])*/uy;
/** Where the server takes the next sign, a quote too, into what a `#`, an `@` or a `|` begins. */
const TAKES_NEXT = /[#@](?![ >]|$)|\|\//y;
const DIGITS = /\d+/y;
const TAG = /\$[A-Za-z0-9_]*/y;
const BINARY = /'[\dA-Fa-f]*'(?!')/y;
const UNSEEN = /[\p{Z}\p{Cf}\p{Cc}]/uy;
export const OUTSIDE_ASCII = /[^\0-\x7f]/;

function refusedAt(text: string, at: number, sentence: (line: string) => string): GreptimedbError {
  let line = 1;
  for (let end = text.indexOf("\n"); end !== -1 && end < at; end = text.indexOf("\n", end + 1)) line += 1;
  return refusedBeforeSend(`${sentence(line.toLocaleString("en-US"))} Nothing was sent.`);
}

function unseen(text: string, at: number): GreptimedbError {
  const code = (text.codePointAt(at) ?? 0).toString(16).toUpperCase().padStart(4, "0");
  return refusedAt(
    text,
    at,
    (line) => `This text holds a sign that cannot be seen (U+${code}) in line ${line}. Type a space in its place.`,
  );
}

const unclosed = (what: string, text: string, at: number): GreptimedbError =>
  refusedAt(text, at, (line) => `A ${what} that opens in line ${line} does not close.`);

const unclear = (text: string, at: number): GreptimedbError =>
  refusedAt(text, at, (line) => `A ${text[at]} in line ${line} stands beside a sign this package does not read there.`);

/** Where a quoted piece ends that opens at `at` with the sign `quote`, which stands twice for itself. */
function endOfQuote(text: string, at: number, quote: string): number {
  for (let end = text.indexOf(quote, at + 1); end !== -1; end = text.indexOf(quote, end + 2)) {
    if (text[end + 1] !== quote) return end + 1;
  }
  throw unclosed("quote", text, at);
}

/** Where the sticky `pattern` ends that begins at `at`, or `at` where it does not. */
function endOf(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** Where the white space or the comment that begins at `at` ends, or `at` where none does. */
export function endOfRoom(text: string, at: number): number {
  const space = endOf(SPACE, text, at);
  if (space !== at) return space;
  if (text.startsWith("--", at)) {
    // A carriage return alone does not end the line.
    const end = text.indexOf("\n", at);
    return end === -1 ? text.length : end;
  }
  if (!text.startsWith("/*", at)) return at;
  const end = text.indexOf("*/", at + 2);
  if (end === -1) throw unclosed("comment", text, at);
  return end + 2;
}

/** Where the text ends that a `$` opens at `at`, or undefined where it is a placeholder, which ends at `tag`. */
function endOfDollars(text: string, at: number, tag: number): number | undefined {
  if (text[tag] !== "$") return undefined;
  const mark = text.slice(at, tag + 1);
  const end = text.indexOf(mark, tag + 1);
  if (end === -1) throw unclosed("quote", text, at);
  return end + mark.length;
}

/** The kind of the piece that begins at `at`, and where it ends. */
function pieceAt(text: string, at: number): readonly [kind: number, end: number] {
  const sign = text[at] as string;
  if (sign === "'") return [TEXT, endOfQuote(text, at, sign)];
  if (sign === '"' || sign === "`") return [NAME, endOfQuote(text, at, sign)];
  const digits = endOf(DIGITS, text, at);
  if (digits !== at) return [NUMBER, digits];
  if (sign === "$") {
    const tag = endOf(TAG, text, at);
    if (OUTSIDE_ASCII.test(text[tag] ?? "")) throw unclear(text, at);
    const end = endOfDollars(text, at, tag);
    return end === undefined ? [SIGN, tag] : [TEXT, end];
  }
  if (text.startsWith("@@ ", at)) return [SIGN, at + 2];
  const first = endOf(FIRST, text, at);
  if (first === at) {
    if (endOf(TAKES_NEXT, text, at) !== at) throw unclear(text, at);
    if (endOf(UNSEEN, text, at) !== at) throw unseen(text, at);
    return [SIGN, at + 1];
  }
  const end = endOf(REST, text, first);
  const word = text.slice(at, end);
  if (word.includes("$") && OUTSIDE_ASCII.test(word)) throw unclear(text, at + word.indexOf("$"));
  if (/^x$/i.test(word) && text[end] === "'" && endOf(BINARY, text, end) === end) {
    throw refusedAt(text, at, (line) => `A binary value in line ${line} holds more than hexadecimal digits.`);
  }
  return [WORD, end];
}

/** Reads `text` once from its start to its end. */
export function piecesOf(text: string): Pieces {
  const [kinds, starts, ends]: [number[], number[], number[]] = [[], [], []];
  let statements = 0;
  let isTql = false;
  /** Whether anything of a statement came since the last `;`. */
  let isBegun = false;
  /** The brackets that are open in a statement of TQL, and whether its first ones have closed. */
  let open = 0;
  let isEnded = false;
  for (let at = 0; at < text.length && !isEnded;) {
    const room = endOfRoom(text, at);
    if (room !== at) {
      at = room;
      continue;
    }
    const [kind, end] = pieceAt(text, at);
    const sign = kind === SIGN ? text[at] : "";
    if (isTql) {
      if (sign === "(") open += 1;
      if (sign === ")") open -= 1;
      isEnded = sign !== "" && open <= 0;
    } else if (sign === ";") isBegun = false;
    else if (!isBegun) {
      isBegun = true;
      statements += 1;
      isTql = statements === 1 && kind === WORD && text.slice(at, end).toUpperCase() === "TQL";
    }
    kinds.push(kind);
    starts.push(at);
    ends.push(end);
    at = end;
  }
  return { text, kinds, starts, ends, statements, isTql };
}
