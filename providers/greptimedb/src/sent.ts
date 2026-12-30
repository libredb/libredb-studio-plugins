/**
 * The editor's text as it is sent: checked, one statement, and turned into the question for its plan where that is
 * asked. A place the server names in what was sent is given back as a place in what was typed.
 */
import { cutShort, withLineFeeds } from "./cut";
import { type FailureFacts, refusedBeforeSend } from "./errors";
import { type Pieces, piecesOf, SIGN, wordAt } from "./text";

const MAX_TEXT_MIB = 1;
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. Nothing was sent.`;
const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is. Nothing was sent.";
const NO_UPDATE =
  "GreptimeDB has no UPDATE. An INSERT with the same primary key and time replaces the row. Nothing was sent.";

const several = (count: number): string =>
  `This text holds ${count.toLocaleString("en-US")} statements, and one is run at a time. Select one of them. Nothing was sent.`;

/** What is said where the server would cut the text short, also with other line ends (cut.ts). */
const CUT = {
  TQL: "GreptimeDB finds a TQL query by its line and column, and counts a letter outside of ASCII and a line end of Windows inside of quotes in another way. Begin a new line behind such a letter or write it as \\u00e9, and keep what stands in quotes in one line. Nothing was sent.",
  flow: "GreptimeDB finds the query of a flow by its line and column, and counts a letter outside of ASCII and a line end of Windows inside of quotes in another way. Begin a new line behind such a letter, and leave out the ; at the end. Nothing was sent.",
} as const;

/** One piece of the typed text that was sent as another: `added` in the place of what stood from `at` to `end`. */
interface Edit {
  readonly at: number;
  readonly end: number;
  readonly added: string;
}

export interface Sent {
  readonly sql: string;
  readonly pieces: Pieces;
  /** The first word in capitals, or an empty text where the statement begins with none. */
  readonly word: string;
  /** The place of a fault in the typed text, from 1, or undefined where it is not in there. */
  positionOf(place: FailureFacts["place"]): number | undefined;
}

/** The first piece that is no `;`. */
function firstOf({ text, kinds, starts }: Pieces): number {
  let first = 0;
  while (kinds[first] === SIGN && text[starts[first] as number] === ";") first += 1;
  return first;
}

/** What makes the statement one for its plan, or undefined where it is one already. */
function planEdit(pieces: Pieces, first: number): Edit | undefined {
  const at = pieces.starts[first] as number;
  const word = wordAt(pieces, first);
  if (word === "EXPLAIN") return undefined;
  if (word !== "TQL") return { at, end: at, added: "EXPLAIN " };
  // The server explains PromQL with a word of its own.
  if (!/^EVAL(?:UATE)?$/.test(wordAt(pieces, first + 1))) return undefined;
  return { at: pieces.starts[first + 1] as number, end: pieces.ends[first + 1] as number, added: "EXPLAIN" };
}

/** Where a line and a column of `sql` are, from 0; a column is one character, whatever it takes in UTF-16. */
function offsetOf(sql: string, [line, column]: NonNullable<FailureFacts["place"]>): number | undefined {
  let at = 0;
  for (let left = line; left > 1; left -= 1) {
    at = sql.indexOf("\n", at) + 1;
    if (at === 0) return undefined;
  }
  for (let left = column; left > 1; left -= 1) {
    const code = sql.codePointAt(at);
    if (code === undefined || code === 10) return undefined;
    at += code > 0xffff ? 2 : 1;
  }
  return at;
}

/** The pieces of what is sent for `typed`: the text as it was typed, or with other line ends where it would be cut. */
function uncut(typed: Pieces, first: number): Pieces {
  if (cutShort(typed, first) === undefined) return typed;
  const changed = piecesOf(withLineFeeds(typed));
  const cut = cutShort(changed, first);
  if (cut !== undefined) throw refusedBeforeSend(CUT[cut]);
  return changed;
}

export function sentOf(given: string, isPlan: boolean): Sent {
  if (given.trim() === "") throw refusedBeforeSend(NO_STATEMENT);
  if (Buffer.byteLength(given, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!given.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const typed = piecesOf(given);
  if (typed.statements === 0) throw refusedBeforeSend(NO_STATEMENT);
  if (typed.statements > 1) throw refusedBeforeSend(several(typed.statements));
  const first = firstOf(typed);
  const word = wordAt(typed, first);
  if (word === "UPDATE") throw refusedBeforeSend(NO_UPDATE);
  const pieces = uncut(typed, first);
  const { text } = pieces;
  const edit = isPlan ? planEdit(pieces, first) : undefined;
  const sql = edit === undefined ? text : `${text.slice(0, edit.at)}${edit.added}${text.slice(edit.end)}`;
  return {
    sql,
    pieces: edit === undefined ? pieces : piecesOf(sql),
    word: edit?.added === "EXPLAIN " ? "EXPLAIN" : word,
    positionOf(place) {
      const at = place === undefined ? undefined : offsetOf(sql, place);
      if (at === undefined || edit === undefined || at < edit.at) return at === undefined ? undefined : at + 1;
      const behind = at - edit.added.length + (edit.end - edit.at);
      return Math.max(behind, edit.at) + 1;
    },
  };
}
