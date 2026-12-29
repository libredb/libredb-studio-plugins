/**
 * The read-only gate of the editor. While read-only mode holds, the package reads the statement itself and sends only
 * what it knows as a read, for a statement and for a plan of one alike.
 *
 * The rule is an allowlist: a sign, a first word or a called name the gate does not know is refused, never passed on.
 */
import { namesOf } from "./functions";
import { shownSentence } from "./shown";
import { NO_STATEMENT, type Token, tokensOf } from "./statement";

/** The signs of the server's grammar; every other character in code is one the gate cannot place. */
const SIGNS: ReadonlySet<string> = new Set("();,.+-*/%=<>!|&~:");
/** The longest part of a word a sentence repeats. */
const MAX_SHOWN = 80;

const READ_ONLY = "this connection is read-only";

function shown(word: string): string {
  return word.length > MAX_SHOWN ? `${word.slice(0, MAX_SHOWN)}...` : word;
}

function isSign(token: Token | undefined, text: string): boolean {
  return token?.kind === "sign" && token.text === text;
}

function wordOf(token: Token | undefined): string | undefined {
  return token?.kind === "word" ? token.text.toUpperCase() : undefined;
}

/** The place of the first token of `tokens` from `at` on that is no opening parenthesis. */
function behindBrackets(tokens: readonly Token[], at: number): number {
  let next = at;
  while (isSign(tokens[next], "(")) next += 1;
  return next;
}

/** The place of the statement an EXPLAIN explains. */
function explained(tokens: readonly Token[]): number {
  let at = 1;
  for (;;) {
    const word = wordOf(tokens[at]);
    if (word === "ANALYZE") at += 1;
    else if (word === "VERBOSE") at += 2;
    else if (word === "RATIO") {
      at += 2;
      // A share such as 0.5 is two numbers with a point between.
      if (isSign(tokens[at], ".")) at += 2;
    } else return behindBrackets(tokens, at);
  }
}

/** The word a statement starts with that is no read, or the place its calls are looked for from. */
function startOf(tokens: readonly Token[]): { readonly other: string } | { readonly from: number } {
  const at = behindBrackets(tokens, 0);
  const first = wordOf(tokens[at]) ?? "This text";
  if (first === "SELECT") return { from: at };
  if (at === 0 && ["SHOW", "DESC", "DESCRIBE"].includes(first)) return { from: at };
  if (at > 0 || first !== "EXPLAIN") return { other: first };
  const from = explained(tokens);
  const inner = wordOf(tokens[from]);
  return inner === "SELECT" ? { from } : { other: `EXPLAIN ${inner ?? "of this text"}` };
}

/** Whether the word at `at`, which a parenthesis follows, stands there as a word of the grammar. */
function isGrammar(grammar: ReadonlySet<string>, tokens: readonly Token[], at: number, word: string): boolean {
  if (grammar.has(word)) return true;
  // Two that a server without them reads as the name of a function in any other place.
  if (word === "OVER") return isSign(tokens[at - 1], ")");
  return (word === "ANY" || word === "SOME") && wordOf(tokens[at + 2]) === "SELECT";
}

/**
 * Why a read-only connection to a server of `version` does not send `text`, or undefined for a read and on any other
 * connection.
 */
export function refuseWrite(readOnly: boolean, text: string, version: string | undefined): string | undefined {
  if (!readOnly) return undefined;
  const tokens: Token[] = [];
  for (const token of tokensOf(text)) {
    if (token.kind === "open" || (token.kind === "sign" && !SIGNS.has(token.text))) {
      return shownSentence(
        `This text holds a ${token.text} this package cannot place, and ${READ_ONLY}. Nothing was sent.`,
      );
    }
    tokens.push(token);
  }
  if (tokens.length === 0) return NO_STATEMENT;
  const start = startOf(tokens);
  if ("other" in start) {
    return shownSentence(
      `${shown(start.other)} is not a read this package knows, and ${READ_ONLY}: turn off Read-only in its settings to run it. Nothing was sent.`,
    );
  }
  const { reads, grammar } = namesOf(version);
  for (const [at, token] of tokens.entries()) {
    if (at < start.from) continue;
    if (!isSign(tokens[at + 1], "(") || (token.kind !== "word" && token.kind !== "name")) continue;
    // The server keeps the backticks of a name, so none written in them is a function of its own.
    const word = token.kind === "word" ? token.text : "";
    if (isGrammar(grammar, tokens, at, word.toUpperCase()) || reads.has(word.toLowerCase())) continue;
    return shownSentence(
      `This text calls ${shown(token.text)}, which this package does not know as a read, and ${READ_ONLY}. Nothing was sent.`,
    );
  }
  return undefined;
}
