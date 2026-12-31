/**
 * What a text holds: its words, names, texts, numbers and signs, and the one statement in it. A text is read once, as
 * Harper's own parser reads it, before anything is sent, and what the two could read differently is refused.
 *
 * What is sent is the statement alone. Harper takes everything up to the first space for the kind of the statement, so
 * a comment in front of it, or a line break behind its first word, would keep it from being read. Every statement is
 * formed here: the client takes a `Statement` and no other text (client.ts).
 */
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import { doubleKeepsDigits } from "@libredb/provider-sdk/values";
import manifest from "../libredb-provider.json" with { type: "json" };
import { refusedBeforeSend } from "./errors";

type Facts = Parameters<typeof grammarFromFacts>[0];
/** The editor's own grammar, so both find the same statements. */
const GRAMMAR = grammarFromFacts(manifest.engines[0]?.sqlText.grammar as unknown as Facts);

declare const ALONE: unique symbol;
/** One statement as Harper reads it, without anything around it. */
export type Statement = string & { readonly [ALONE]: true };

export interface Token {
  /** A bare word, a name in backticks, a text in quotes, a number or a sign. */
  readonly kind: "word" | "name" | "text" | "number" | "sign";
  /** What it holds, without its quotes. */
  readonly value: string;
  /** Where it begins and ends in the statement. */
  readonly at: number;
  readonly end: number;
}

export interface Reading {
  readonly statement: Statement;
  readonly tokens: readonly Token[];
}

const MAX_TEXT_MIB = 1;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
/** No two parts of it match the same digits, so a long run of them is read once. */
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![A-Za-z0-9_])/y;
/** The signs of Harper's documented SQL, the longest first. */
const SIGN = /<>|<=|>=|!=|\|\||[(),.*/+\-%=<>;]/y;
const BLANK = /[ \t\r\n]+/y;
/** What a name in backticks must not hold: the server looks for quotes and comments before it looks for names. */
const NOT_IN_A_NAME = /['"[\]`\\]|--|\/\*/;
/** The longest piece of the text a refusal repeats. */
const MAX_SHOWN = 80;

const TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes.`;
const NOT_SENDABLE = "The text holds a character that cannot be sent as it is.";
const NO_STATEMENT = "The editor holds no statement.";
const ONE_ONLY = "Harper runs only the first statement of a text. Run them one by one.";
const NOT_CLOSED = "A quote or a comment is not closed.";
const TWO_COMMENTS = "Harper ends a comment that begins with /*/ right there. Put a space behind the /*.";
const SQUARE = "Harper's documents write a name in backticks: `name`. Square brackets are not sent.";
const TWO_BACKTICKS = "Two backticks side by side are not sent.";
const NAME_FORM = "A name with a quote, a bracket, a backslash, -- or /* cannot be written in Harper's SQL.";
const TWO_QUOTES = "Write a text with a quote inside it in single quotes, each single quote of it twice.";
const BACKSLASH = "Harper reads a backslash before a quote in two ways. Put another character between them.";
const PREFIXED = "Harper drops a letter before a quote, so N'..' and X'..' are plain texts. Write the text without it.";
const ARROW = "-> is not sent. SEARCH_JSON('name', attribute) reads a member of an object.";
const QUOTED_PATH = "Harper reads the expression of SEARCH_JSON from a text. Write it in quotes.";
const OTHER_SIGN = "The text holds a sign outside of quotes that Harper's documented SQL does not have.";

const shown = (piece: string): string => (piece.length > MAX_SHOWN ? `${piece.slice(0, MAX_SHOWN)}...` : piece);

/** Whether `name` can stand in backticks. */
export const canBeQuoted = (name: string): boolean => name !== "" && !NOT_IN_A_NAME.test(name);

/** What `pattern` finds in `text` at `at`. */
function readAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

export function isSign(token: Token | undefined, sign: string): boolean {
  return token?.kind === "sign" && token.value === sign;
}

/** The bare word `token` is, in lower case, or an empty text for anything else. */
export const wordOf = (token: Token | undefined): string => (token?.kind === "word" ? token.value.toLowerCase() : "");

/** The words that stand for a value by themselves. */
export const STANDS_FOR_VALUE = /^(?:null|true|false|curdate|current_(?:date|timestamp))$/;
/** What is said of a word of SQL where a name stands. */
export const inBackticks = (word: string): string =>
  `${word} is a word of SQL here. Write a name like it in backticks.`;

export const isName = (token: Token | undefined): boolean => token?.kind === "word" || token?.kind === "name";

type Part = Pick<Token, "kind" | "value">;

/** The part a quoted span of the text is. */
function quotedPart(raw: string): Part {
  const [quote] = raw;
  const value = raw.slice(1, -1);
  if (quote === "`") {
    if (!canBeQuoted(value)) throw refusedBeforeSend(NAME_FORM);
    return { kind: "name", value };
  }
  if (quote !== "'" && quote !== '"') throw refusedBeforeSend(OTHER_SIGN);
  if (/\\['"]/.test(raw)) throw refusedBeforeSend(BACKSLASH);
  // One spelling of a quote inside a text is sent.
  if (quote === '"' && /""|''/.test(value)) throw refusedBeforeSend(TWO_QUOTES);
  return { kind: "text", value };
}

/** @throws The refusal of a number the server would change, or read as something else. */
function checkNumber(number: string): void {
  if (/^\d+[eE]/.test(number)) {
    const pointed = number.replace(/[eE]/, ".0$&");
    throw refusedBeforeSend(`Harper 5.3 reads ${shown(number)} as a name. Write it with a point: ${shown(pointed)}.`);
  }
  if (doubleKeepsDigits(number)) return;
  throw refusedBeforeSend(
    /^\d+$/.test(number)
      ? `Harper would round ${shown(number)}. Write it in quotes for a BigInt attribute.`
      : `Harper would round ${shown(number)}. Its numbers hold about 15 digits.`,
  );
}

/** The part that begins at `at` outside of quotes. */
function barePart(text: string, at: number, before: readonly Token[]): Part {
  const word = readAt(WORD, text, at);
  if (word !== undefined) {
    if (/^[nx]$/i.test(word) && text[at + 1] === "'") throw refusedBeforeSend(PREFIXED);
    return { kind: "word", value: word };
  }
  const number = readAt(NUMBER, text, at);
  if (number !== undefined) {
    checkNumber(number);
    return { kind: "number", value: number };
  }
  if (text.startsWith("->", at)) throw refusedBeforeSend(ARROW);
  const opensSearch = isSign(before.at(-1), "(") && wordOf(before.at(-2)) === "search_json";
  if (opensSearch && /[$[{]/.test(text[at] as string)) throw refusedBeforeSend(QUOTED_PATH);
  if (text[at] === "[") throw refusedBeforeSend(SQUARE);
  const sign = readAt(SIGN, text, at);
  if (sign === undefined) throw refusedBeforeSend(OTHER_SIGN);
  return { kind: "sign", value: sign };
}

/** `text` without its comments, each one a space, and its parts by their place in that. */
function partsOf(text: string): { readonly kept: string; readonly parts: readonly Token[] } {
  const parts: Token[] = [];
  let kept = "";
  for (let at = 0; at < text.length;) {
    const blank = readAt(BLANK, text, at);
    if (blank !== undefined) {
      kept += blank;
      at += blank.length;
      continue;
    }
    if (text.startsWith("``", at)) throw refusedBeforeSend(TWO_BACKTICKS);
    const span = text[at] === "[" ? null : readSqlSpan(text, at, GRAMMAR);
    if (span !== null && !span.terminated) throw refusedBeforeSend(NOT_CLOSED);
    if (span?.kind === "block-comment" && text.startsWith("/*/", at)) throw refusedBeforeSend(TWO_COMMENTS);
    if (span?.kind === "line-comment" || span?.kind === "block-comment") {
      kept += " ";
      at = span.end;
      continue;
    }
    const start = kept.length;
    const part = span === null ? barePart(text, at, parts) : quotedPart(text.slice(at, span.end));
    const end = span === null ? at + part.value.length : span.end;
    kept += text.slice(at, end);
    at = end;
    parts.push({ ...part, at: start, end: kept.length });
  }
  return { kept, parts };
}

/**
 * The one statement of `text`, and what it is made of.
 *
 * @throws The refusal of a text that holds none or more than one, or that Harper may read in another way.
 */
export function readText(text: string): Reading {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TOO_LARGE);
  if (text.includes("\0") || !text.isWellFormed()) throw refusedBeforeSend(NOT_SENDABLE);
  const { kept, parts } = partsOf(text);
  const own = parts.slice(0, parts.findLastIndex((part) => !isSign(part, ";")) + 1);
  const [first, second] = own;
  if (first === undefined) throw refusedBeforeSend(NO_STATEMENT);
  if (own.some((part) => isSign(part, ";"))) throw refusedBeforeSend(ONE_ONLY);
  const head = first.kind === "word" ? first.value.toUpperCase() : kept.slice(first.at, first.end);
  if (second === undefined) return { statement: head as Statement, tokens: [{ ...first, at: 0, end: head.length }] };
  // One space stands between the first word and the rest.
  const moved = head.length + 1 - second.at;
  const tokens = own.map((part, at) =>
    at === 0 ? { ...part, at: 0, end: head.length } : { ...part, at: part.at + moved, end: part.end + moved },
  );
  return { statement: `${head} ${kept.slice(second.at, own.at(-1)?.end)}` as Statement, tokens };
}

/** Where a condition begins: behind one of these words or an opening bracket. */
const OPENS_CONDITION = /^(?:where|and|or|not|on|having)$/;

/** Whether the IN at `at` compares a column with one value, which its brackets hold alone. */
function isLoneIn(tokens: readonly Token[], at: number): boolean {
  const value = tokens[at + 2];
  const holdsOne =
    wordOf(tokens[at]) === "in" &&
    isSign(tokens[at + 1], "(") &&
    (value?.kind === "number" || value?.kind === "text" || /^(?:true|false)$/.test(wordOf(value))) &&
    isSign(tokens[at + 3], ")");
  // Asked for first, so that no name is walked back over twice.
  if (!holdsOne) return false;
  let column = at - 1;
  while (isName(tokens[column]) && isSign(tokens[column - 1], ".")) column -= 2;
  const before = tokens[column - 1];
  return isName(tokens[column]) && (OPENS_CONDITION.test(wordOf(before)) || isSign(before, "("));
}

/**
 * `reading` with `column = value` for each `column IN (value)`: Harper answers an IN of one text with an error, and
 * Studio asks for the one row of a cell that was edited by it.
 */
export function withoutLoneIn(reading: Reading): Reading {
  const { statement, tokens } = reading;
  const lone = [...tokens.keys()].filter((at) => isLoneIn(tokens, at));
  if (lone.length === 0) return reading;
  let [text, done] = ["", 0];
  for (const at of lone) {
    const [sign, value, closes] = [tokens[at], tokens[at + 2], tokens[at + 3]] as [Token, Token, Token];
    text += `${statement.slice(done, sign.at)}= ${statement.slice(value.at, value.end)}`;
    done = closes.end;
  }
  return readText(text + statement.slice(done));
}

/** `statement` up to its token `last`, with `clauses` of the package's own behind it. */
export function withClauses(statement: Statement, last: Token, clauses: readonly string[]): Statement {
  return [statement.slice(0, last.end), ...clauses].join(" ") as Statement;
}

/** A statement of the package's own. */
export const HEALTH = "SELECT 1" as Statement;
