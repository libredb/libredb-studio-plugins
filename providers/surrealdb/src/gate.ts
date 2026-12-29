/**
 * The one gate every text of the editor passes: on a read-only connection it runs only what is made of reading words
 * and listed functions, read whole. What the package does not know is refused, so a statement or a function of a later
 * version is too. From 4.0 on the server's own read-only transaction stands around the text as well (execute.ts), and
 * nothing here counts on it.
 */
import { type SurrealdbError, refusedBeforeSend } from "./errors";
import { type Lexed, lex, type Token } from "./lex";
import { shownName } from "./names";
import { DEFINED_PATHS, READ_FUNCTIONS, READ_METHODS } from "./read-functions";
import { BEHIND_WORDS, EFFECT_WORDS, READING_WORDS } from "./words";

const READ_ONLY = "This connection is read-only: turn off Read-only in its settings to run it. Nothing was run.";
const IN_A_LIST =
  "stands in a FETCH or an OMIT, and its value is not in the text: write the names of the fields there.";
const CALLS_UNREAD = "This text calls something by a name or value the package cannot read.";

/** The first words of the paths that are a constant where they are not called. */
const CONSTANTS = new Set(["math", "time", "duration"]);

/** The tokens of a text by their place, each place past an end holding nothing. */
export class Tokens {
  constructor(
    readonly text: string,
    readonly list: readonly Token[],
  ) {}

  kind(at: number): Token["kind"] | undefined {
    return this.list[at]?.kind;
  }

  written(at: number): string {
    const token = this.list[at];
    return token === undefined ? "" : this.text.slice(token.start, token.end);
  }

  isOp(at: number, written: string): boolean {
    return this.kind(at) === "op" && this.written(at) === written;
  }

  /** The word at `at` in upper case, or nothing where another kind of token stands there. */
  word(at: number): string | undefined {
    return this.kind(at) === "word" ? this.written(at).toUpperCase() : undefined;
  }

  /** Whether the word at `at` names a member of the value before it; two dots before it are those of a range. */
  isMember(at: number): boolean {
    return this.isOp(at - 1, ".") && !this.isOp(at - 2, ".");
  }

  /** Whether the word at `at` is the key of an object or the table of a record id. */
  isKey(at: number): boolean {
    return this.isOp(at + 1, ":");
  }

  /**
   * The text of the record id at `at` whose key may be a list, or nothing where another token stands there. Such a list
   * is SurrealQL like the text around it, so it is read in the same way.
   */
  recordText(at: number): string | undefined {
    const written = this.kind(at) === "string" ? this.written(at) : "";
    return written.startsWith("r") && written.includes("[") ? written.slice(2, -1) : undefined;
  }

  /** Whether an item of a list of a FETCH or an OMIT begins at `at`. */
  beginsItem(at: number): boolean {
    const before = this.word(at - 1);
    return this.isOp(at - 1, ",") || ((before === "FETCH" || before === "OMIT") && !this.isMember(at - 1));
  }

  /** The first parameter that is an item of a FETCH or an OMIT: it names fields by a value the text does not show. */
  parsedParam(): number | undefined {
    // Whether such a list is open, for the text and for each bracket open in it. A field may have the name of a word.
    const lists = [false];
    for (let at = 0; at < this.list.length; at += 1) {
      const last = lists.length - 1;
      const word = this.word(at);
      if (this.kind(at) === "param" && lists[last] && this.beginsItem(at)) return at;
      if (word === "FETCH" || word === "OMIT") lists[last] ||= !this.isMember(at) && !this.isKey(at);
      else if (word === "FROM") lists[last] &&= this.isMember(at) || this.beginsItem(at);
      else if (this.isOp(at, ";")) lists[last] = false;
      else if (this.isOp(at, "(") || this.isOp(at, "[") || this.isOp(at, "{")) lists.push(false);
      else if (last > 0 && (this.isOp(at, ")") || this.isOp(at, "]") || this.isOp(at, "}"))) lists.pop();
    }
    return undefined;
  }

  /** The place behind the path of words joined by `::` that begins at `at`. */
  behindPath(at: number): number {
    let end = at + 1;
    while (this.isOp(end, "::") && this.kind(end + 1) === "word") end += 2;
    return end;
  }

  /** The words of the path from `at` to `end`, in lower case. */
  path(at: number, end: number): string {
    let path = "";
    for (let each = at; each < end; each += 1) path += this.written(each).toLowerCase();
    return path;
  }
}

function functionRefusal(name: string): string {
  const first = name.split("::", 1)[0] as string;
  return DEFINED_PATHS.has(first)
    ? `${shownName(name)} is a function somebody defined, and this package cannot see what it does.`
    : `${shownName(name)} is not one of the functions this package knows as a read.`;
}

/** Why the word at `at` is no part of a read, or nothing. */
function wordRefusal(tokens: Tokens, at: number): string | undefined {
  const word = tokens.word(at) as string;
  const end = tokens.behindPath(at);
  const called = tokens.isOp(end, "(");
  if (tokens.isOp(end, "::")) return CALLS_UNREAD;
  if (end > at + 1) {
    const path = tokens.path(at, end);
    if (called) return READ_FUNCTIONS.has(path) ? undefined : functionRefusal(path);
    return CONSTANTS.has(tokens.written(at).toLowerCase()) ? undefined : CALLS_UNREAD;
  }
  const member = tokens.isMember(at);
  const name = word.toLowerCase();
  if (called && member) return READ_METHODS.has(name) ? undefined : functionRefusal(name);
  if (EFFECT_WORDS.has(word) && !member && !tokens.isKey(at)) return `${word} is not a read.`;
  if (called) return READ_FUNCTIONS.has(name) || READING_WORDS.has(word) ? undefined : functionRefusal(name);
  if (READING_WORDS.has(word) || member) return undefined;
  const next = tokens.word(at + 1);
  const beforeValue = tokens.kind(at + 1) !== undefined && tokens.kind(at + 1) !== "op";
  const first = at === 0 || tokens.isOp(at - 1, ";");
  const last = tokens.kind(at + 1) === undefined || tokens.isOp(at + 1, ";");
  if ((beforeValue && !(next !== undefined && BEHIND_WORDS.has(next))) || (first && last)) {
    return `${shownName(tokens.written(at))} is not a word this package knows as part of a read.`;
  }
  return undefined;
}

/** Whether what stands at `at` is a value, so that a parenthesis behind it calls it. */
function isValue(tokens: Tokens, at: number): boolean {
  const kind = tokens.kind(at);
  if (kind === "op") return [")", "]", "}"].includes(tokens.written(at));
  return kind === "param" || kind === "string" || kind === "number";
}

/** Why a text is not one this package knows as a read, or nothing where it is one. */
export function refusalOf(text: string, { tokens: list, unclear }: Lexed): string | undefined {
  if (unclear !== undefined) return `The package cannot tell where ${unclear} ends.`;
  const tokens = new Tokens(text, list);
  for (let at = 0; at < list.length; at += 1) {
    if (tokens.kind(at) === "word" && !tokens.isOp(at - 1, "::")) {
      const refusal = wordRefusal(tokens, at);
      if (refusal !== undefined) return refusal;
    } else if (tokens.kind(at) === "quoted") {
      if (tokens.isOp(at + 1, "(") || tokens.isOp(at + 1, "::") || tokens.isOp(at - 1, "::")) return CALLS_UNREAD;
    } else if (tokens.isOp(at, "(") && isValue(tokens, at - 1)) return CALLS_UNREAD;
    else if (tokens.isOp(at, "::") && tokens.kind(at - 1) !== "word") return CALLS_UNREAD;
    const inside = tokens.recordText(at);
    const refusal = inside === undefined ? undefined : refusalOf(inside, lex(inside));
    if (refusal !== undefined) return refusal;
  }
  const param = tokens.parsedParam();
  if (param === undefined) return undefined;
  return `${shownName(tokens.written(param))} ${IN_A_LIST}`;
}

/** The failure of a text that a read-only connection does not run. */
export function refusedAsWrite(refusal: string): SurrealdbError {
  return refusedBeforeSend(`${refusal} ${READ_ONLY}`);
}

/** Passes a text of a read-only connection that is a read, and throws at every other one. */
export function refuseWrite(text: string, lexed: Lexed = lex(text)): void {
  const refusal = refusalOf(text, lexed);
  if (refusal !== undefined) throw refusedAsWrite(refusal);
}
