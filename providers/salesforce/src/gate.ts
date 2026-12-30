/**
 * What the editor's text has to be before anything is sent, on every connection: one SOQL query that reads and
 * changes nothing. `SELECT` is SOQL's one verb, and yet a query can change an org: `FOR VIEW` and `FOR REFERENCE`
 * write when a record was last seen, `FOR UPDATE` locks it, and `UPDATE TRACKING` and `UPDATE VIEWSTAT` count into the
 * statistics of articles. These are refused wherever they stand, with everything this package cannot read for certain
 * (lex.ts).
 *
 * A refusal names the place and never the word that stands there, unless it is one of the words below.
 */
import { refusedBeforeSend, type SalesforceError } from "./errors";
import { isInPath, lex, type Token, type Unread } from "./lex";
import { BRACKET_WORDS, FUNCTIONS } from "./soql-words";

/** A statement the gate let pass. */
export interface Reading {
  /** What is sent: the text without a `;` and white space at its end, which Salesforce refuses. */
  readonly statement: string;
  readonly tokens: readonly Token[];
}

/** The service's own bound. */
const MAX_LENGTH = 100_000;
const TOO_LONG = `This statement is longer than ${MAX_LENGTH.toLocaleString("en-US")} characters, the most Salesforce takes.`;
const NOT_SELECT = "This editor runs one SOQL query, which starts with SELECT.";
const SOSL = "SOSL, the search language with FIND, is not offered.";
const HALF_CHARACTER = "The statement holds half of a character, which cannot be sent.";
const FOR =
  "FOR VIEW and FOR REFERENCE mark records as viewed, and FOR UPDATE locks them. This package only reads. Take the clause out.";
const UPDATE =
  "UPDATE TRACKING and UPDATE VIEWSTAT change the statistics of articles. This package only reads. Take the clause out.";
const ALL_ROWS = "ALL ROWS works in Apex alone. Deleted records are not read by this package.";
const ONE_QUERY = "One query at a time.";
const UNKNOWN_CALL = "This package does not know this call as a SOQL function.";
const NOT_OPENED = "This bracket closes none.";
const NOT_CLOSED = "This bracket is never closed.";
const FAULTS: Readonly<Record<Unread["fault"], string>> = {
  string: "This text has no closing quote.",
  escape: "SOQL knows no such escape in a text. A backslash is written \\\\.",
  comment: "SOQL has no comments. Take it out.",
  value: "This is no number, date or time as SOQL writes one.",
  star: "SOQL has no *. FIELDS(ALL) with LIMIT 200 or less reads every field.",
  "double-quote": "SOQL writes a text in single quotes and a name in none.",
  character: "This character has no meaning in SOQL outside a text.",
};

const lowerCased = (words: readonly string[]): ReadonlySet<string> => new Set(words.map((word) => word.toLowerCase()));
const CALLS = lowerCased(FUNCTIONS);
const NO_CALLS = lowerCased(BRACKET_WORDS);
/** What may stand behind a `FOR` or an `UPDATE` that a digit runs into, as in `USD5000FOR VIEW`. */
const BEHIND = lowerCased(["VIEW", "REFERENCE", "UPDATE", "TRACKING", "VIEWSTAT"]);

/** The refusal of what stands at `at`, by the line and the column an editor counts. */
function refusal(text: string, at: number, sentence: string): SalesforceError {
  const lines = text.slice(0, at).split(/\r\n|\n|\r/);
  const column = (lines.at(-1) as string).length + 1;
  return refusedBeforeSend(`Line ${lines.length}, column ${column}: ${sentence}`, at + 1);
}

const isWord = (token: Token | undefined, words: ReadonlySet<string>): boolean =>
  token?.kind === "word" && words.has(token.text.toLowerCase());

/** The sentence a word is refused with, or undefined where it changes nothing. */
function refusedWord(tokens: readonly Token[], index: number): string | undefined {
  const word = (tokens[index] as Token).text.toLowerCase();
  const next = tokens[index + 1];
  if (isInPath(tokens, index)) return undefined;
  if (word === "for" || (/[0-9]for$/.test(word) && isWord(next, BEHIND))) return FOR;
  if (word === "update" || (/[0-9]update$/.test(word) && isWord(next, BEHIND))) return UPDATE;
  return word === "all" && next?.text.toLowerCase() === "rows" ? ALL_ROWS : undefined;
}

/** Whether the bracket at `index` is that of a call nobody listed. */
function isUnknownCall(tokens: readonly Token[], index: number): boolean {
  const caller = tokens[index - 1];
  if (caller?.kind !== "word") return false;
  // A name of a path is no function, whatever it is called.
  if (tokens[index - 2]?.text === ".") return true;
  return !isWord(caller, CALLS) && !isWord(caller, NO_CALLS);
}

/** Reads the editor's text, or throws the refusal of it. */
export function readStatement(text: string): Reading {
  if (text.length > MAX_LENGTH) throw refusedBeforeSend(TOO_LONG);
  const first = /^[ \t\n\r]*([A-Za-z_][A-Za-z0-9_]*)?/.exec(text)?.[1]?.toLowerCase();
  if (first === "find") throw refusedBeforeSend(SOSL);
  if (first !== "select") throw refusedBeforeSend(NOT_SELECT);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const read = lex(text);
  if ("fault" in read) throw refusal(text, read.at, FAULTS[read.fault]);
  const last = read.at(-1) as Token;
  const tokens = last.text === ";" ? read.slice(0, -1) : read;
  /** Where each bracket that is open stands. */
  const open: number[] = [];
  for (const [index, { kind, text: written, at }] of tokens.entries()) {
    if (written === ";") throw refusal(text, at, ONE_QUERY);
    if (written === "(") {
      if (isUnknownCall(tokens, index)) throw refusal(text, (tokens[index - 1] as Token).at, UNKNOWN_CALL);
      open.push(at);
    }
    if (written === ")" && open.pop() === undefined) throw refusal(text, at, NOT_OPENED);
    const refused = kind === "word" ? refusedWord(tokens, index) : undefined;
    if (refused !== undefined) throw refusal(text, at, refused);
  }
  const [unclosed] = open;
  if (unclosed !== undefined) throw refusal(text, unclosed, NOT_CLOSED);
  const end = tokens.at(-1) as Token;
  return { statement: text.slice(0, end.at + end.text.length), tokens };
}
