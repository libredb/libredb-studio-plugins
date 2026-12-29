/**
 * Reads a statement's text into its tokens, for both dialects, in one pass. What the kind of a statement, the check of
 * a read-only connection and the reading of a schema's DDL need is here and nothing more: where a quote, a comment and
 * a hint end, what is a word and what is a name in quotes. Each rule is the server's own, measured on the emulator.
 *
 * A text the server cannot read is read as far as it goes, with the reason in `fault`.
 */
import type { Dialect } from "./connection-options";

export type TokenKind =
  /** Letters, digits and `_` without quotes. */
  | "word"
  /** A name in quotes; `value` is what stands in them. */
  | "name"
  /** A text in quotes. */
  | "text"
  | "number"
  /** One character of any other kind. */
  | "mark"
  /** A hint; `value` is what stands in its brackets. */
  | "hint";

export interface Token {
  readonly kind: TokenKind;
  /** A word, a mark or the inside of a name or a hint, as it was written; empty for a text and a number. */
  readonly value: string;
  readonly from: number;
  /** One past its last character. */
  readonly to: number;
  /** A PostgreSQL text in which a backslash escapes. */
  readonly escapes?: true;
}

export interface Tokens {
  readonly tokens: readonly Token[];
  /** Why the text is not read to its end, or holds what no statement can. */
  readonly fault?: string;
}

export const FAULTS = Object.freeze({
  quote: "a quote that is not closed",
  comment: "a comment that is not closed",
  hint: "a hint that is not closed",
  escapedName: "a name in quotes with a backslash",
  unicodeName: 'a name written as U&"..."',
  character: "a character outside plain ASCII that is in no quotes",
});

const isLineEnd = (character: string | undefined): boolean => character === "\n" || character === "\r";
const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const isDigit = (code: number): boolean => code >= 48 && code <= 57;
const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

class StatementReader {
  private readonly tokens: Token[] = [];
  private at = 0;
  private fault: string | undefined;

  constructor(
    private readonly text: string,
    private readonly dialect: Dialect,
  ) {}

  read(): Tokens {
    while (this.at < this.text.length) {
      if (!this.next()) break;
    }
    return { tokens: this.tokens, ...(this.fault === undefined ? {} : { fault: this.fault }) };
  }

  private add(kind: TokenKind, from: number, value = "", escapes = false): true {
    this.tokens.push({ kind, value, from, to: this.at, ...(escapes ? { escapes: true as const } : {}) });
    return true;
  }

  /** Notes the first reason and goes on where the text can still be read. */
  private note(fault: string): true {
    this.fault ??= fault;
    return true;
  }

  private stop(fault: string): false {
    this.note(fault);
    this.at = this.text.length;
    return false;
  }

  /** Reads what begins here; false where nothing behind it can be read. */
  private next(): boolean {
    const { text, dialect, at } = this;
    const code = text.charCodeAt(at);
    const character = text[at] as string;
    const following = text[at + 1];
    if (isSpace(code)) {
      this.at += 1;
      // A server takes neither for a space in both dialects, so the check of a read-only connection refuses them.
      return code === 11 || code === 12 ? this.note(FAULTS.character) : true;
    }
    if (code > 126 || code < 32) {
      this.at += 1;
      this.note(FAULTS.character);
      return this.add("mark", at, character);
    }
    const google = dialect === "g";
    if ((character === "-" && following === "-") || (google && character === "#")) return this.lineComment();
    if (character === "/" && following === "*") {
      return !google && text[at + 2] === "@" ? this.hint(3, "*/") : this.comment();
    }
    if (google && character === "@" && following === "{") return this.hint(2, "}");
    if (character === "'" || (google && character === '"')) return google ? this.googleText(character) : this.pgText();
    if (google ? character === "`" : character === '"') return google ? this.googleName() : this.pgName();
    if (!google && character === "$") {
      DOLLAR_TAG.lastIndex = at;
      const tag = DOLLAR_TAG.exec(text)?.[0];
      if (tag !== undefined) return this.dollarText(tag);
    }
    if (isLetter(code)) return this.word();
    if (isDigit(code)) return this.number();
    this.at += 1;
    return this.add("mark", at, character);
  }

  private lineComment(): true {
    while (this.at < this.text.length && !isLineEnd(this.text[this.at])) this.at += 1;
    return true;
  }

  private comment(): boolean {
    const { text } = this;
    let depth = 0;
    do {
      const pair = text.startsWith("/*", this.at) ? 1 : text.startsWith("*/", this.at) ? -1 : 0;
      if (this.at >= text.length) return this.stop(FAULTS.comment);
      // Only PostgreSQL's comments stand in one another.
      if (pair === 1 && depth > 0 && this.dialect === "g") this.at += 1;
      else {
        depth += pair;
        this.at += pair === 0 ? 1 : 2;
      }
    } while (depth > 0);
    return true;
  }

  private hint(opens: number, closes: string): boolean {
    const { text, at } = this;
    const end = text.indexOf(closes, at + opens);
    if (end === -1) return this.stop(FAULTS.hint);
    this.at = end + closes.length;
    return this.add("hint", at, text.slice(at + opens, end));
  }

  private googleText(quote: string): boolean {
    const { text, at } = this;
    const long = text.startsWith(quote.repeat(3), at);
    const closes = long ? quote.repeat(3) : quote;
    this.at += closes.length;
    for (;;) {
      const character = text[this.at];
      if (character === undefined || (!long && isLineEnd(character))) return this.stop(FAULTS.quote);
      if (character === "\\") this.at += 2;
      else if (text.startsWith(closes, this.at)) {
        this.at += closes.length;
        return this.add("text", at);
      } else this.at += 1;
    }
  }

  private googleName(): boolean {
    const { text, at } = this;
    this.at += 1;
    for (;;) {
      const character = text[this.at];
      if (character === undefined || isLineEnd(character)) return this.stop(FAULTS.quote);
      if (character === "\\") {
        this.note(FAULTS.escapedName);
        this.at += 2;
      } else {
        this.at += 1;
        if (character === "`") return this.add("name", at, text.slice(at + 1, this.at - 1));
      }
    }
  }

  private pgText(): boolean {
    const { text, at } = this;
    const last = this.tokens.at(-1);
    const prefixed = last?.kind === "word" && last.to === at && last.value.toLowerCase() === "e";
    // Two texts with a line end between them are one, and the second is read as the first one was.
    const escapes = prefixed || (last?.kind === "text" && last.escapes === true);
    this.at += 1;
    for (;;) {
      const character = text[this.at];
      if (character === undefined) return this.stop(FAULTS.quote);
      if (character === "\\" && escapes) this.at += 2;
      else if (character !== "'") this.at += 1;
      else if (text[this.at + 1] === "'") this.at += 2;
      else {
        this.at += 1;
        return this.add("text", at, "", escapes);
      }
    }
  }

  private pgName(): boolean {
    const { text, at } = this;
    if (text[at - 1] === "&") this.note(FAULTS.unicodeName);
    this.at += 1;
    for (;;) {
      const end = text.indexOf('"', this.at);
      if (end === -1) return this.stop(FAULTS.quote);
      this.at = end + 1;
      if (text[this.at] === '"') this.at += 1;
      else return this.add("name", at, text.slice(at + 1, end).replaceAll('""', '"'));
    }
  }

  private dollarText(tag: string): boolean {
    const { text, at } = this;
    const end = text.indexOf(tag, at + tag.length);
    if (end === -1) return this.stop(FAULTS.quote);
    this.at = end + tag.length;
    return this.add("text", at);
  }

  private word(): true {
    const { text, at, dialect } = this;
    for (;;) {
      const code = text.charCodeAt(this.at);
      // PostgreSQL takes a dollar sign into a word behind its first letter.
      if (!isLetter(code) && !isDigit(code) && !(dialect === "p" && code === 36)) break;
      this.at += 1;
    }
    return this.add("word", at, text.slice(at, this.at));
  }

  private number(): true {
    const { text, at } = this;
    while (isLetter(text.charCodeAt(this.at)) || isDigit(text.charCodeAt(this.at))) this.at += 1;
    return this.add("number", at);
  }
}

export function readTokens(text: string, dialect: Dialect): Tokens {
  return new StatementReader(text, dialect).read();
}

export const isMark = (token: Token | undefined, value: string): boolean =>
  token?.kind === "mark" && token.value === value;

/** Whether `token` is `word`, given in capitals, written without quotes. */
export const isWord = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.value.length === word.length && token.value.toUpperCase() === word;

/** The first word behind hints and open brackets, in capitals; empty where something else stands there. */
export function firstWord(tokens: readonly Token[]): string {
  const first = tokens.find((token) => token.kind !== "hint" && !isMark(token, "("));
  return first?.kind === "word" ? first.value.toUpperCase() : "";
}
