/**
 * The read-only gate of the editor. While read-only mode holds, the package reads the statement itself and sends only
 * what it knows as a read.
 *
 * The rule is an allowlist: a sign, a first word or a called name the gate does not know is refused, never passed on.
 */
import { GRAMMAR_WORDS, readsOf } from "./functions";
import { shownSentence } from "./shown";
import { NO_STATEMENT, type Token, tokensOf, wordOf } from "./statement";

/** The signs of the server's grammar; every other character in code is one the gate cannot place. */
const SIGNS: ReadonlySet<string> = new Set("();,.+-*/%=<>!|^:?{}");
/** What a parenthesis never stands behind in a read the gate knows. */
const NEVER_BEFORE_A_PARENTHESIS: ReadonlySet<string> = new Set([")", "}", "?", ":", "."]);
const READS: ReadonlySet<string> = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);
const DESCRIBES: ReadonlySet<string> = new Set(["DESC", "DESCRIBE"]);
/** The words no read holds outside of quotes; the server lets nothing be named by one. */
const WRITES: ReadonlySet<string> = new Set([
  "INTO",
  "IMPORT",
  "EXPORT",
  "EXECUTE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "DROP",
  "ALTER",
  "GRANT",
  "TRUNCATE",
]);
/** Those of them that are a function's name in front of a parenthesis. */
const ALSO_FUNCTIONS: ReadonlySet<string> = new Set(["INSERT", "TRUNCATE"]);
/** The longest part of a word a sentence repeats. */
const MAX_SHOWN = 80;

const READ_ONLY = "this connection is read-only";
const NOT_SENT = "Nothing was sent.";

function shown(word: string): string {
  return word.length > MAX_SHOWN ? `${word.slice(0, MAX_SHOWN)}...` : word;
}

function isSign(token: Token | undefined, text: string): boolean {
  return token?.kind === "sign" && token.text === text;
}

function noRead(what: string): string {
  return shownSentence(
    `${shown(what)} is not a read this package knows, and ${READ_ONLY}: turn off Read-only in its settings to run it. ${NOT_SENT}`,
  );
}

function notPlaced(what: string): string {
  return shownSentence(`This text holds ${what} this package cannot place, and ${READ_ONLY}. ${NOT_SENT}`);
}

/** The words of a statement whose first ones are not those of a read, or undefined for a read. */
function otherStart(tokens: readonly Token[]): string | undefined {
  let at = 0;
  while (isSign(tokens[at], "(")) at += 1;
  const first = wordOf(tokens[at]) ?? "This text";
  if (READS.has(first) || (at === 0 && DESCRIBES.has(first))) return undefined;
  if (at > 0 || first !== "EXPLAIN") return first;
  const [second, third] = [wordOf(tokens[1]), wordOf(tokens[2])];
  return second === "VIRTUAL" && third !== undefined && READS.has(third) ? undefined : "EXPLAIN";
}

/** The place of the parenthesis that closes the one at `open`, or undefined where the list between is no list of names. */
function endOfNames(tokens: readonly Token[], open: number): number | undefined {
  let at = open + 1;
  for (;;) {
    const kind = tokens[at]?.kind;
    if (kind !== "word" && kind !== "name") return undefined;
    if (isSign(tokens[at + 1], ")")) return at + 1;
    if (!isSign(tokens[at + 1], ",")) return undefined;
    at += 2;
  }
}

/**
 * Whether the name at `at`, which a parenthesis follows, is that of a table with the names of its columns: behind AS or
 * a parenthesis that closed, or as a common table, whose own query then stands behind AS.
 */
function namesColumns(tokens: readonly Token[], at: number, isCommonTable: boolean): boolean {
  const before = tokens[at - 1];
  const isDerived = wordOf(before) === "AS" || isSign(before, ")");
  if (!isDerived && !isCommonTable) return false;
  const end = endOfNames(tokens, at + 1);
  if (end === undefined) return false;
  return isDerived || (wordOf(tokens[end + 1]) === "AS" && isSign(tokens[end + 2], "("));
}

/** Whether the word at `at`, which a parenthesis follows, is a function known as a read or a word of the grammar. */
function isKnown(tokens: readonly Token[], at: number, reads: ReadonlySet<string>): boolean {
  const word = wordOf(tokens[at]);
  if (word === undefined || isSign(tokens[at - 1], ".")) return false;
  return reads.has(word) || GRAMMAR_WORDS.has(word) || (word === "NOW" && isSign(tokens[at + 2], ")"));
}

/** Why a read-only connection does not send what stands behind its first word, or undefined where it does. */
function refuseCode(tokens: readonly Token[], release: string): string | undefined {
  const reads = readsOf(release);
  /** For each open parenthesis, and for the text itself, whether the list of its common tables goes on. */
  const inWith: boolean[] = [false];
  for (const [at, token] of tokens.entries()) {
    const opens = isSign(tokens[at + 1], "(");
    if (token.kind === "sign") {
      if (token.text === ";" && at < tokens.length - 1) return notPlaced("a second statement, or a ;");
      if (opens && NEVER_BEFORE_A_PARENTHESIS.has(token.text)) return notPlaced(`a ${token.text} in front of a (`);
      if (token.text === "(") inWith.push(false);
      if (token.text === ")" && inWith.length > 1) inWith.pop();
      continue;
    }
    const word = wordOf(token);
    if (word !== undefined && WRITES.has(word) && !(opens && ALSO_FUNCTIONS.has(word))) return noRead(word);
    if (word === "WITH") inWith[inWith.length - 1] = true;
    else if (word !== undefined && READS.has(word)) inWith[inWith.length - 1] = false;
    if (!opens || (token.kind !== "word" && token.kind !== "name")) continue;
    if (isKnown(tokens, at, reads)) continue;
    const before = tokens[at - 1];
    const isCommonTable = wordOf(before) === "WITH" || (inWith.at(-1) === true && isSign(before, ","));
    if (namesColumns(tokens, at, isCommonTable)) continue;
    return shownSentence(
      `This text calls ${shown(token.text)}, which this package does not know as a read, and ${READ_ONLY}. ${NOT_SENT}`,
    );
  }
  return undefined;
}

/**
 * Why a read-only connection to a server of `release` does not send `text`, or undefined for a read and on any other
 * connection.
 */
export function refuseWrite(readOnly: boolean, text: string, release: string): string | undefined {
  if (!readOnly) return undefined;
  const tokens: Token[] = [];
  for (const token of tokensOf(text)) {
    if (token.kind === "open") return notPlaced(`a ${token.text} without an end, which`);
    if (token.kind === "sign" && !SIGNS.has(token.text)) return notPlaced(`a character (${token.text})`);
    tokens.push(token);
  }
  if (tokens.length === 0) return NO_STATEMENT;
  const other = otherStart(tokens);
  return other === undefined ? refuseCode(tokens, release) : noRead(other);
}
