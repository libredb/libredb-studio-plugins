/**
 * A text of the editor read as the server reads it: its pieces, each with its place, and what is refused in it on every
 * connection. The server hands a text it cannot parse to a second process, Buddy, which reads it by other rules, so a
 * form the two do not read alike is refused here and never guessed at.
 *
 * What is sent is the statement from its first word to its last, comments in front and behind cut.
 */
import { refusedBeforeSend } from "./errors";

export interface Piece {
  /** `text` is a quoted text, its value without the quotes and the escapes; `name` is a name in backticks. */
  readonly kind: "word" | "name" | "text" | "number" | "sign";
  readonly value: string;
  readonly start: number;
  readonly end: number;
  /** How many brackets are open around it; a bracket stands at the depth outside of it. */
  readonly depth: number;
}

export interface Statement {
  /** The statement as the user wrote it, from its first piece to its last. */
  readonly text: string;
  /** Its pieces, their places counted from the start of `text`. */
  readonly pieces: readonly Piece[];
}

const MAX_TEXT_MIB = 1;
const NOTHING_SENT = "Nothing was sent.";
const REFUSED = {
  empty: `There is no statement in this text. ${NOTHING_SENT}`,
  large: `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. ${NOTHING_SENT}`,
  half: `The text holds half of a character, which cannot be sent as it is. ${NOTHING_SENT}`,
  nul: `The text holds the character NUL, at which the server stops reading. ${NOTHING_SENT}`,
  unseen: `The text holds a character that is no letter, sign or space of Manticore's outside of quotes. Write a plain space there. ${NOTHING_SENT}`,
  line: `Manticore has no comment that starts with --, # or //. Write /* and */ around it. ${NOTHING_SENT}`,
  executable: `Manticore reads /*! ... */ as a comment, and not as code. ${NOTHING_SENT}`,
  comment: `This comment is not closed where it seems to be. Write a space behind /* and in front of */. ${NOTHING_SENT}`,
  split: `A comment stands inside of a word. ${NOTHING_SENT}`,
  double: `Manticore quotes a text in single quotes. ${NOTHING_SENT}`,
  quote: `A quoted text is not closed, or a line of it ends with a backslash. ${NOTHING_SENT}`,
  name: `A name in backticks is not closed, or holds more than letters, digits and _. ${NOTHING_SENT}`,
  hint: `A hint, /*+ ... */, stands behind the FROM of a SELECT and nowhere else. ${NOTHING_SENT}`,
  second: `Manticore runs one statement at a time here. ${NOTHING_SENT}`,
} as const;
const INTERNAL = "LibreDB Studio does not open the server's internal tables.";

const SPACE = /[ \t\r\n]+/y;
/** The server takes every byte above ASCII for a letter. Only what a reader sees as one is let through. */
const LETTER = String.raw`[A-Za-z_\p{L}\p{N}\p{M}]`;
const WORD = new RegExp(
  `(?!\\p{Default_Ignorable_Code_Point})${LETTER}(?:(?!\\p{Default_Ignorable_Code_Point})${LETTER})*`,
  "uy",
);
/** A number with a point or a signed exponent ends by itself: in `1.5FROM` the word FROM stands behind it. */
const NUMBER = /\d+\.\d*(?:[eE][+-]?\d+)?|\d+[eE][+-]\d+|\d+(?:[eE]\d+)?(?![A-Za-z0-9_\u0080-\uffff])/y;
/** The same behind a point, where it is a part of a JSON path and takes no point into it: `j.0.limit`. */
const PATH_NUMBER = /\d+(?![A-Za-z0-9_\u0080-\uffff])/y;
const NAME = /`((?:[\w@.:$]|(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{M}])+)`/uy;
const TEXT = /'[^'\\]*(?:\\[^\n][^'\\]*)*'/y;
const LINE_COMMENT = /--|#|\/\//y;
const SIGN = /[!$%&()*+,\-./:;<=>?@[\\\]^{|}~]/y;
const WORD_CHARACTER = /[\w\u0080-\uffff]/;

/** `value` in capitals where it is plain ASCII, which alone the server compares without its case. */
const upper = (value: string): string => (/^[\x00-\x7f]*$/.test(value) ? value.toUpperCase() : value);
export const lower = (value: string): string => (/^[\x00-\x7f]*$/.test(value) ? value.toLowerCase() : value);

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", "0": "\0" };
const unescaped = (quoted: string): string =>
  quoted.replace(/\\([\s\S])/g, (_, character: string) => ESCAPES[character] ?? character);

/**
 * The end of the comment that starts at `at`, or -1 where it has none that all readers agree on. The server takes a star
 * and what follows it together, so it does not see the end of a comment with an odd star before it; Buddy passes over
 * the first character behind the opening.
 */
function commentEnd(text: string, at: number): number {
  const end = text.indexOf("*/", at + 2);
  if (end < at + 3) return -1;
  let star = text.indexOf("*", at + 2);
  while (star !== -1 && star < end) star = text.indexOf("*", star + 2);
  return star === end ? end + 2 : -1;
}

/** The pieces of `text`, in one pass, with a statement's own end sign among them. */
function piecesOf(text: string): Piece[] {
  const pieces: Piece[] = [];
  let [at, depth] = [0, 0];
  let inHint = false;
  /** What `form` finds at the place, which it then passes. */
  const taken = (form: RegExp): RegExpExecArray | null => {
    form.lastIndex = at;
    const found = form.exec(text);
    if (found !== null) at = form.lastIndex;
    return found;
  };
  while (at < text.length) {
    if (taken(SPACE) !== null) continue;
    const start = at;
    const add = (kind: Piece["kind"], value: string): void => {
      pieces.push({ kind, value, start, end: at, depth });
    };
    const two = text.slice(at, at + 2);
    if (two === "/*") {
      const third = text[at + 2];
      if (third === "!") throw refusedBeforeSend(REFUSED.executable);
      if (third === "+" && !inHint) {
        inHint = true;
        at += 3;
        add("sign", "/*+");
        continue;
      }
      at = inHint ? -1 : commentEnd(text, at);
      if (at === -1) throw refusedBeforeSend(REFUSED.comment);
      if (WORD_CHARACTER.test(text[start - 1] ?? "") && WORD_CHARACTER.test(text[at] ?? "")) {
        throw refusedBeforeSend(REFUSED.split);
      }
      continue;
    }
    if (two === "*/" && inHint) {
      inHint = false;
      at += 2;
      add("sign", "*/");
      continue;
    }
    if (taken(LINE_COMMENT) !== null) throw refusedBeforeSend(REFUSED.line);
    const character = text[at];
    if (character === "'") {
      const found = taken(TEXT)?.[0];
      if (found === undefined) throw refusedBeforeSend(REFUSED.quote);
      add("text", unescaped(found.slice(1, -1)));
      continue;
    }
    if (character === '"') throw refusedBeforeSend(REFUSED.double);
    if (character === "`") {
      const found = taken(NAME)?.[1];
      if (found === undefined) throw refusedBeforeSend(REFUSED.name);
      add("name", found);
      continue;
    }
    const number = taken(isSign(pieces.at(-1), ".") ? PATH_NUMBER : NUMBER)?.[0];
    if (number !== undefined) {
      add("number", number);
      continue;
    }
    const word = taken(WORD)?.[0];
    if (word !== undefined) {
      add("word", word);
      continue;
    }
    const sign = taken(SIGN)?.[0];
    if (sign === undefined) throw refusedBeforeSend(REFUSED.unseen);
    if (sign === ")" || sign === "]") depth = Math.max(0, depth - 1);
    add("sign", sign);
    if (sign === "(" || sign === "[") depth += 1;
  }
  if (inHint) throw refusedBeforeSend(REFUSED.comment);
  return pieces;
}

const isSign = (piece: Piece | undefined, value: string): boolean => piece?.kind === "sign" && piece.value === value;

/** The word at `at` in capitals; undefined for a piece of another kind. */
export function wordAt(pieces: readonly Piece[], at: number): string | undefined {
  const piece = pieces[at];
  return piece?.kind === "word" ? upper(piece.value) : undefined;
}

/** Whether the word at `at` stands as a word of the grammar, and not as a member of a JSON value or a variable. */
export function isGrammar(pieces: readonly Piece[], at: number): boolean {
  return !isSign(pieces[at - 1], ".") && !isSign(pieces[at - 1], "@");
}

/** A name that leads to a table of the server's own, written whole in one text. */
const INTERNAL_NAME = /\.\s*@|^\s*@@\s*system\b/i;
/** Two words of a text with a space between them, or JSON: a sentence or a document, which is not taken for a name. */
const NO_NAME = /[^\s.@`]\s+[^\s.@`]|[{"]/;
/** The statements whose quoted texts are data, and never the name of a table, but for those that `isRewritten` finds. */
const HOLDS_DATA = new Set(["SELECT", "INSERT", "REPLACE", "UPDATE", "DELETE", "EXPLAIN"]);

/** Whether Buddy may read this statement again by rules of its own, so its quoted values are looked at like the rest. */
function isRewritten(pieces: readonly Piece[]): boolean {
  const first = wordAt(pieces, 0);
  if (first === "CALL") return wordAt(pieces, 1) === "CHAT";
  return first === "SELECT" || (first === "REPLACE" && pieces.some((_, at) => wordAt(pieces, at) === "SELECT"));
}

/** Whether the piece at `at` is what MATCH searches for, which stays a text whoever reads it while it holds no quote. */
export function isSearched(pieces: readonly Piece[], at: number): boolean {
  const piece = pieces[at];
  if (piece?.kind !== "text" || piece.value.includes("'")) return false;
  return isSign(pieces[at - 1], "(") && wordAt(pieces, at - 2) === "MATCH";
}

/**
 * Whether `closing` stands behind `times` of `sign` in `text`, with nothing between them but what a reader may leave
 * out: quotes, spaces, the alias `t` and, with `comments`, comments. In one pass, so its time grows with the text alone.
 */
function leadsTo(text: string, sign: string, times: number, closing: RegExp, comments: boolean): boolean {
  let [at, seen, isClosed] = [0, 0, comments];
  while (at < text.length) {
    const character = text[at] as string;
    closing.lastIndex = at;
    if (seen >= times && closing.test(text)) return true;
    if (character === sign) seen += 1;
    else if (seen > 0 && isClosed && text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      isClosed = end !== -1;
      if (isClosed) at = end + 1;
      else seen = 0;
    } else {
      const isAlias = /t/i.test(character) && /\s/.test(text[at - 1] ?? "") && !WORD_CHARACTER.test(text[at + 1] ?? "");
      if (!isAlias && !/['`\\\s]/.test(character)) seen = 0;
    }
    at += 1;
  }
  return false;
}

/** Whether `text` leads to an internal table, whatever a reader leaves out of it. */
const leadsInside = (text: string): boolean =>
  [false, true].some(
    (comments) => leadsTo(text, ".", 1, /@/y, comments) || leadsTo(text, "@", 2, /system\b/iy, comments),
  );

/** Whether `sql` names an internal table for a reader that leaves out quotes and other names of a table. */
function hidesInternal(sql: string, pieces: readonly Piece[]): boolean {
  if (!sql.includes("@")) return false;
  const [isAll, isSelect] = [isRewritten(pieces), wordAt(pieces, 0) === "SELECT"];
  // A comment of the user's stays one for every reader, so a space stands for it here.
  let [bare, last] = ["", 0];
  for (const [at, { kind, value, start, end }] of pieces.entries()) {
    if (start > last) bare += " ";
    last = end;
    const isData = kind === "text" && (!isAll || (isSelect && isSearched(pieces, at)));
    bare += isData ? "_" : sql.slice(start, end);
    // Two readers may see two ends of a search with a quote in it.
    const isCut = !isData && kind === "text" && wordAt(pieces, at - 2) === "MATCH" && value.includes("'");
    if (isCut && value.includes(".") && value.lastIndexOf("@") > value.indexOf(".")) return true;
  }
  return leadsInside(bare);
}

/** Whether the pieces of `sql` name an internal table, in any spelling the server or Buddy may read as one. */
function namesInternal(sql: string, pieces: readonly Piece[]): boolean {
  if (hidesInternal(sql, pieces)) return true;
  const data = HOLDS_DATA.has(wordAt(pieces, 0) ?? "");
  return pieces.some(({ kind, value }, at) => {
    if (kind === "name" && INTERNAL_NAME.test(value)) return true;
    if (kind === "text") return !data && !NO_NAME.test(value) && leadsInside(value);
    const next = pieces[at + 1];
    if (isSign(pieces[at], ".")) return isSign(next, "@") || (next?.kind === "name" && next.value.startsWith("@"));
    if (!isSign(pieces[at], "@")) return false;
    const [named, after] = [next, pieces[at + 2]];
    if (named?.kind === "name") return /^@?system\b/i.test(named.value);
    return isSign(named, "@") && after !== undefined && /^system\b/i.test(after.value);
  });
}

/** Where the word FROM of a SELECT stands outside of brackets, or -1. */
export function fromOf(pieces: readonly Piece[]): number {
  if (wordAt(pieces, 0) !== "SELECT") return -1;
  return pieces.findIndex(({ depth }, at) => depth === 0 && wordAt(pieces, at) === "FROM" && isGrammar(pieces, at));
}

/** The table a SELECT joins, of which the server takes one and gives it no other name, in small letters. */
export function joinedTable(pieces: readonly Piece[]): string | undefined {
  const at = pieces.findIndex((_, place) => wordAt(pieces, place) === "JOIN" && isGrammar(pieces, place));
  return at === -1 ? undefined : lower(pieces[at + 1]?.value ?? "");
}

/**
 * Reads `text` as one statement.
 *
 * @throws {ManticoreError} For everything that is refused on every connection, before anything is sent.
 */
export function readStatement(text: string): Statement {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(REFUSED.large);
  if (!text.isWellFormed()) throw refusedBeforeSend(REFUSED.half);
  if (text.includes("\0")) throw refusedBeforeSend(REFUSED.nul);
  const all = piecesOf(text);
  if (isSign(all.at(-1), ";")) all.pop();
  const [first] = all;
  if (first === undefined) throw refusedBeforeSend(REFUSED.empty);
  if (all.some((piece) => isSign(piece, ";"))) throw refusedBeforeSend(REFUSED.second);
  const hint = all.findIndex((piece) => isSign(piece, "/*+"));
  if (hint !== -1) {
    const from = fromOf(all);
    if (from === -1 || from > hint) throw refusedBeforeSend(REFUSED.hint);
  }
  if (namesInternal(text, all)) throw refusedBeforeSend(INTERNAL);
  const pieces = all.map((piece) => ({ ...piece, start: piece.start - first.start, end: piece.end - first.start }));
  return { text: text.slice(first.start, first.start + (pieces.at(-1) as Piece).end), pieces };
}

/**
 * Refuses `sql` where it names an internal table, whoever wrote it. The client asks this of every text it sends, so the
 * rule holds for the tree and the panels as it does for the editor.
 */
export function refuseInternal(sql: string): void {
  // Each spelling holds the sign, and most statements do not.
  if (sql.includes("@") && namesInternal(sql, piecesOf(sql))) throw refusedBeforeSend(INTERNAL);
}
