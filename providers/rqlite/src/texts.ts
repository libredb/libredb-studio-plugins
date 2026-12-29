/**
 * What a text holds: its words, names, literals and signs, and the one statement in it. A text is read once, as SQLite
 * reads it, before anything is sent.
 *
 * What is sent is the statement alone, from its first word to its last. SQLite names a column that has no name after
 * the text up to its end, so a comment behind the statement would become a part of the column's name. Every request of
 * the package is formed here: the client takes a `Statement` and no other text (client.ts).
 */
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };
import { refusedBeforeSend } from "./errors";

type Facts = Parameters<typeof grammarFromFacts>[0];
/** The editor's own grammar, so both find the same statements. */
export const GRAMMAR = grammarFromFacts(manifest.engines[0]?.sqlText.grammar as unknown as Facts);

declare const ALONE: unique symbol;
/** One statement without anything around it. */
export type Statement = string & { readonly [ALONE]: true };

export interface Token {
  /** A bare word or number, a quoted name, a literal in single quotes, or any other character. */
  readonly kind: "word" | "name" | "text" | "sign";
  /** What it holds, without its quotes. */
  readonly value: string;
}

export interface Reading {
  readonly statement: Statement;
  readonly tokens: readonly Token[];
}

const MAX_TEXT_MIB = 1;
/** SQLite's letters of a name: ASCII letters, digits, `_`, `$` and everything past ASCII. */
const WORD = /[A-Za-z0-9_$\u0080-\uffff]+/y;
/** SQLite passes over this sign in front of a word, and reads it as a letter inside of one. */
const BYTE_ORDER_MARK = "\ufeff";

const TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes.`;
const NOT_READ = "The text holds a character that SQLite does not read.";
const DOLLARS = "The text holds $$ or $name$ outside of quotes, which SQLite and the editor read differently.";
const MARKED = "The text holds a byte order mark outside of quotes. Take it out.";
const NAMED = "The text holds a named parameter, and this package sends none: write the value in the statement.";
const NO_STATEMENT = "The editor holds no statement.";
const ONE_ONLY = "rqlite takes one statement at a time. Run them one by one.";
const NO_WORD = "The text does not begin with a word of SQL.";

/** What stands between the quotes of `raw`, a quote that is written twice as one. */
function unquoted(raw: string): string {
  const [quote = ""] = raw;
  const inner = raw.slice(1, -1);
  return quote === "[" ? inner : inner.replaceAll(quote + quote, quote);
}

/**
 * Whether `tokens`, which neither begin nor end with a `;`, are one statement. The first `;` ends any but a trigger,
 * whose own end is the first END behind a `;`: no statement of its body begins with that word. SQLite takes BEGIN, END
 * and many other words as names too, so no other place of one says where a trigger ends.
 */
function areOne(tokens: readonly Token[]): boolean {
  const isWord = (at: number, word: RegExp): boolean => tokens[at]?.kind === "word" && word.test(tokens[at].value);
  if (!tokens.some((token) => isSign(token, ";"))) return true;
  if (!isWord(0, /^CREATE$/i) || !isWord(isWord(1, /^TEMP(?:ORARY)?$/i) ? 2 : 1, /^TRIGGER$/i)) return false;
  return tokens.findIndex((_, at) => isSign(tokens[at - 1], ";") && isWord(at, /^END$/i)) === tokens.length - 1;
}

/**
 * The one statement of `text`, and what it is made of.
 *
 * @throws The refusal of a text that holds none or more than one, or that may be read in two ways.
 */
export function readText(text: string): Reading {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TOO_LARGE);
  if (text.includes("\0") || !text.isWellFormed()) throw refusedBeforeSend(NOT_READ);
  const tokens: Token[] = [];
  let [start, end] = [-1, 0];
  const add = (token: Token, at: number, behind: number): void => {
    tokens.push(token);
    if (token.kind === "sign" && token.value === ";") return;
    if (start === -1) start = at;
    end = behind;
  };
  for (let at = 0; at < text.length;) {
    const span = readSqlSpan(text, at, GRAMMAR);
    if (span !== null) {
      if (span.kind === "dollar-string") throw refusedBeforeSend(DOLLARS);
      const raw = text.slice(at, span.end);
      if (span.kind === "quoted-identifier") add({ kind: "name", value: unquoted(raw) }, at, span.end);
      else if (span.kind === "string") add({ kind: "text", value: unquoted(raw) }, at, span.end);
      at = span.end;
      continue;
    }
    WORD.lastIndex = at;
    const word = WORD.exec(text)?.[0];
    if (word?.includes(BYTE_ORDER_MARK)) throw refusedBeforeSend(MARKED);
    const value = word ?? (text[at] as string);
    // A bracket behind the name is a part of it for SQLite, with whatever stands in it: a quote there opens nothing.
    if (/^[:@#$]/.test(value)) throw refusedBeforeSend(NAMED);
    add({ kind: word === undefined ? "sign" : "word", value }, at, at + value.length);
    at += value.length;
  }
  if (start === -1) throw refusedBeforeSend(NO_STATEMENT);
  const own = tokens.slice(
    tokens.findIndex((token) => !isSign(token, ";")),
    tokens.findLastIndex((token) => !isSign(token, ";")) + 1,
  );
  if (!areOne(own)) throw refusedBeforeSend(ONE_ONLY);
  const [first] = own;
  if (!isSign(first, "(") && !(first?.kind === "word" && /^[A-Za-z]+$/.test(first.value))) {
    throw refusedBeforeSend(NO_WORD);
  }
  return { statement: text.slice(start, end) as Statement, tokens: own };
}

/** The statement of a text of the package's own. */
export const statementOf = (text: string): Statement => readText(text).statement;

export function isSign(token: Token | undefined, sign: string): boolean {
  return token?.kind === "sign" && token.value === sign;
}

/** `value` as a literal of a statement of the package's own. */
export function asLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
