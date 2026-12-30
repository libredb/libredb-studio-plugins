/**
 * How Dremio reads a statement, piece by piece: the lexer of Apache Calcite, as it was measured on 26.0.5. Studio reads
 * a text by the facts of the manifest, which cannot say all of this, so what the package decides over a text is decided
 * over these pieces.
 *
 * Three of its rules are no other lexer's. `/**` takes the sign behind it along, unless that is `/`, so the text
 * `/***` with a `/` behind it opens a comment and does not close it. And a number ends with its last digit, whatever
 * stands behind it: `1FROM` is `1` and `FROM`. And outside of a comment a star with a slash behind it is one sign, so
 * a comment right behind the star of a multiplication opens none.
 */

export const WORD = 0;
export const NUMBER = 1;
/** A name in double quotes. */
export const NAME = 2;
/** A text in single quotes. */
export const TEXT = 3;
export const SIGN = 4;
/** What opens and is never closed: a quote or a comment. The server reads no statement with one. */
export const OPEN = 5;

export type Room = "space" | "line" | "slashes" | "block";

/** The pieces of a text, side by side, since a long one has very many. */
export interface Pieces {
  readonly kinds: readonly number[];
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

/** The letters of Dremio's names, `$` and digits of other scripts among them; every other sign outside ASCII is none. */
const LETTERS =
  "$A-Z_a-z\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u1fff\\u3040-\\u318f\\u3300-\\u337f\\u3400-\\u3d2d\\u4e00-\\u9fff\\uf900-\\ufaff";
const IS_WORD = new RegExp(`[${LETTERS}][${LETTERS}0-9]*`, "y");
const IS_NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const IS_SPACE = /[ \t\n\r\f]+/y;
const LINE_END = /[\n\r]/g;

/** Where the match of the sticky `pattern` at `at` ends, or `at` where it has none. */
function past(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** Index just past the quoted text at `at`, in which the quote is written twice, or -1 where it stays open. */
function pastQuote(text: string, at: number): number {
  const quote = text[at] as string;
  for (let end = text.indexOf(quote, at + 1); end !== -1; end = text.indexOf(quote, end + 2)) {
    if (text[end + 1] !== quote) return end + 1;
  }
  return -1;
}

/** Index just past the comment at `at`, or -1 where it stays open. */
function pastComment(text: string, at: number): number {
  const inside = text[at + 2] === "*" && text[at + 3] !== "/" ? at + 4 : at + 2;
  const end = text.indexOf("*/", inside);
  return end === -1 ? -1 : end + 2;
}

/** Whether what stands at `at`, a slash and a star, opens a hint, which is code to the server. */
const opensHint = (text: string, at: number): boolean => text[at + 2] === "+" && text[at + 3] !== "/";

/** The pieces of `text`; `room` is told what stands between them. */
export function piecesOf(text: string, room?: (kind: Room, start: number, end: number) => void): Pieces {
  const pieces = { kinds: [] as number[], starts: [] as number[], ends: [] as number[] };
  const add = (kind: number, start: number, end: number): number => {
    pieces.kinds.push(kind);
    pieces.starts.push(start);
    pieces.ends.push(end);
    return end;
  };
  const skip = (kind: Room, start: number, end: number): number => {
    room?.(kind, start, end);
    return end;
  };
  for (let at = 0; at < text.length;) {
    const sign = text[at] as string;
    const two = text.slice(at, at + 2);
    if (two === "--" || two === "//") {
      LINE_END.lastIndex = at;
      at = skip(two === "--" ? "line" : "slashes", at, LINE_END.exec(text)?.index ?? text.length);
      continue;
    }
    if (two === "/*" && !opensHint(text, at)) {
      const end = pastComment(text, at);
      at = end === -1 ? add(OPEN, at, text.length) : skip("block", at, end);
      continue;
    }
    if (sign === "'" || sign === '"') {
      const end = pastQuote(text, at);
      at = end === -1 ? add(OPEN, at, text.length) : add(sign === "'" ? TEXT : NAME, at, end);
      continue;
    }
    let end = past(IS_SPACE, text, at);
    if (end > at) at = skip("space", at, end);
    else if ((end = past(IS_NUMBER, text, at)) > at) at = add(NUMBER, at, end);
    else if ((end = past(IS_WORD, text, at)) > at) at = add(WORD, at, end);
    else at = add(SIGN, at, two === "*/" ? at + 2 : at + 1);
  }
  return pieces;
}

export interface OneStatement {
  /** The text with a blank for each `;` that ends it, so every place in it stays where it was. */
  readonly text: string;
  /** Whether a `;` has code behind it. */
  readonly isSeveral: boolean;
  /** Whether there is no code at all. */
  readonly isEmpty: boolean;
}

/** The statement without the `;` behind it. */
export function oneStatement(text: string, { kinds, starts }: Pieces): OneStatement {
  const isEnd = (index: number): boolean => kinds[index] === SIGN && text[starts[index] as number] === ";";
  let last = kinds.length;
  while (last > 0 && isEnd(last - 1)) last -= 1;
  let sent = text.slice(0, starts[last] ?? text.length);
  for (let index = last; index < kinds.length; index += 1) {
    const at = starts[index] as number;
    sent += ` ${text.slice(at + 1, starts[index + 1] ?? text.length)}`;
  }
  return { text: sent, isSeveral: kinds.slice(0, last).some((_, index) => isEnd(index)), isEmpty: last === 0 };
}
