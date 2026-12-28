/**
 * The read-only gate: while read-only mode holds, the package reads a statement to its end and sends only what it can
 * tell is a query. The server's own read-only transaction stands behind it and refuses every write to a table, but it
 * does not cover sequences, the session and administration statements.
 *
 * The rule is an allowlist: a character, a form or an end the reader does not know is refused, never passed on. A
 * character outside ASCII is allowed in quotes and comments alone, so no case folding of the server can make a word of
 * it. What a function does is not in the text: none of the server's own writes, two evaluate a text they are given and are
 * refused by name, and one somebody made can draw from a sequence.
 */
import { type Token, tokensOf, UnreadableText } from "./tokens";

const QUERY_ONLY = "Only SELECT is sent while read-only mode holds.";

const isSign = (token: Token | undefined, sign: string): boolean => token?.kind === "sign" && token.text === sign;

/** Why `statement` is refused in read-only mode, or undefined where it is a query. */
export function refuseWrite(statement: string): string | undefined {
  try {
    return refusalOf(tokensOf(statement));
  } catch (error) {
    if (!(error instanceof UnreadableText)) throw error;
    const sentence = `The statement holds ${error.message}, so Studio cannot tell that it only reads.`;
    return error.instead === undefined ? sentence : `${sentence} ${error.instead}`;
  }
}

function refusalOf(tokens: Iterable<Token>): string | undefined {
  /** The first word, once it was read. */
  let first: string | undefined;
  let depth = 0;
  /** How many parentheses stand open where the first word does. */
  let base = 0;
  /** Whether the query a WITH stands before has not come yet. */
  let awaiting = false;
  let before: Token | undefined;
  let ended = false;
  for (const token of tokens) {
    if (ended) return "The statement goes on after a semicolon.";
    if (first === undefined) {
      if (isSign(token, "(")) {
        depth += 1;
        continue;
      }
      if (token.kind !== "word" || (token.text !== "SELECT" && token.text !== "WITH")) return QUERY_ONLY;
      first = token.text;
      base = depth;
      awaiting = first === "WITH";
    } else if (awaiting && depth === base && isSign(before, ")")) {
      // Behind the last common table expression only a query may stand.
      if (isSign(token, "(") || (token.kind === "word" && token.text === "SELECT")) awaiting = false;
      else if (!isSign(token, ",") && !(token.kind === "word" && token.text === "AS")) return QUERY_ONLY;
    }
    if (token.kind === "sign") {
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth -= 1;
      else if (token.text === ";") ended = true;
    } else if (token.kind === "word" || token.kind === "name") {
      if (EVALUATORS.has(token.text)) return `${token.text} evaluates a text that Studio does not read.`;
      const refusal = token.kind === "word" ? refusedWord(token.text, before) : undefined;
      if (refusal !== undefined) return refusal;
    }
    before = token;
  }
  return first === undefined || awaiting ? QUERY_ONLY : undefined;
}

/** The server's functions that evaluate a text, which stands in a string where this reader does not look. */
const EVALUATORS: ReadonlySet<string> = new Set(["EVALUATE_EXPRESSION", "DETERMINE_DEFAULT_VALUE"]);

function refusedWord(word: string, before: Token | undefined): string | undefined {
  if (word === "NEXTVAL") return "NEXTVAL draws from a sequence, which changes it.";
  if (word === "INTO") return "SELECT ... INTO stores what it reads.";
  if ((word === "UPDATE" || word === "SHARE") && before?.kind === "word" && before.text === "FOR") {
    return `FOR ${word} locks the rows it reads.`;
  }
  return undefined;
}
