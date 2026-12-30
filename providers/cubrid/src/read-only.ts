/**
 * The read-only gate: while read-only mode holds, the package reads a statement to its end and sends only what it can
 * tell is a query. CUBRID has no read-only transaction, so this reading comes first; behind it the server has to call
 * the statement a SELECT, and what ran is rolled back.
 *
 * The rule is an allowlist: a character, a form or a name the reader does not know is refused, never passed on. What a
 * view's own functions do is not in the text, which is what the rollback is for.
 */
import { ARGUMENTS, WINDOWED, WITH_INTERVAL } from "./functions";
import { isSign, isWord, openingWord, type Token, tokensOf, upperCased } from "./tokens";

const READS_ONLY = "Only statements that read are sent while read-only mode holds.";
const FIRST_WORDS: ReadonlySet<string> = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "VALUE",
  "SHOW",
  "DESC",
  "DESCRIBE",
  "EXPLAIN",
]);

/** Reserved words that no query holds but as a word of its own that changes or stores something. */
const REFUSED_WORDS: Readonly<Record<string, string>> = Object.freeze({
  UPDATE: "UPDATE changes rows or locks them.",
  DELETE: "DELETE changes data.",
  MERGE: "MERGE changes data.",
  INTO: "INTO stores what a query reads.",
  TO: "TO stores what a query reads.",
});
/** Functions of the server's that change what they are given, or reach outside the database. */
const REFUSED_CALLS: ReadonlySet<string> = new Set([
  "INCR",
  "DECR",
  "SERIAL_NEXT_VALUE",
  "CLOB_FROM_FILE",
  "BLOB_FROM_FILE",
  "DBLINK",
]);
const DECIMAL = /^[0-9.]+(?:E[+-]?[0-9]+)?$/i;
const NEXT_VALUES: ReadonlySet<string> = new Set(["NEXT_VALUE", "NEXTVAL"]);
/** Words before a session variable, which every other name before an `@` would make a table of another server of. */
const BEFORE_VARIABLE: ReadonlySet<string> = new Set(
  "ALL AND ANY BETWEEN BY CASE DISTINCT DIV ELSE ESCAPE FROM HAVING IN INTERVAL LIKE LIMIT MOD NOT ON OR RLIKE SELECT SOME THEN VALUES WHEN WHERE XOR".split(
    " ",
  ),
);

/** An open bracket, with what stands before it where that is a name. */
interface Frame {
  readonly closes: string;
  readonly opened: number;
  readonly name?: Token;
  readonly afterDot: boolean;
  readonly before: Token | undefined;
  /** Whether the columns of a JSON_TABLE stand in it. */
  columns: boolean;
  commas: number;
  /** Where the second argument starts. */
  second: number | undefined;
}

/** Why `statement` is refused in read-only mode, or undefined where it is a query. */
export function refuseWrite(statement: string): string | undefined {
  if (!FIRST_WORDS.has(openingWord(statement))) return READS_ONLY;
  const tokens = [...tokensOf(statement)];
  const frames: Frame[] = [];
  for (const [index, token] of tokens.entries()) {
    const refusal = refusedToken(tokens, index) ?? refusedBracket(tokens, index, token, frames);
    if (refusal !== undefined) return refusal;
  }
  return frames.length > 0 ? "The statement holds a parenthesis that is not closed." : undefined;
}

function refusedToken(tokens: readonly Token[], index: number): string | undefined {
  const { kind, text } = tokens[index] as Token;
  const [before, after] = [tokens[index - 1], tokens[index + 1]];
  if (kind === "open") return "The statement holds a quote that is not closed.";
  if (kind === "unknown") {
    return "The statement holds a character outside names, strings and comments that is not read here.";
  }
  if (kind === "number") {
    const attached = after !== undefined && after.at === (tokens[index] as Token).end && after.kind === "word";
    // An F there makes a decimal number a FLOAT.
    return attached && !(after.text === "F" && DECIMAL.test(text))
      ? "The statement holds a number with a letter directly behind it."
      : undefined;
  }
  if (kind === "word" || kind === "name") {
    if (isBehindDot(tokens, index) && NEXT_VALUES.has(upperCased(text))) {
      return `${upperCased(text)} draws from a serial, which changes it.`;
    }
    return kind === "word" ? refusedWord(text, before, after) : undefined;
  }
  if (kind !== "sign") return undefined;
  if (text === ";" && after !== undefined && !isSign(after, ";")) return "The statement goes on after a semicolon.";
  if (text === ":" && isSign(after, "=") && (tokens[index] as Token).end === after?.at) {
    return "A := stores a session variable.";
  }
  if (text !== "@" || before === undefined) return undefined;
  if (before.kind === "sign" && before.text !== ")") return undefined;
  return before.kind === "word" && BEFORE_VARIABLE.has(before.text) && !isBehindDot(tokens, index - 1)
    ? undefined
    : "A name with an @ behind it reads from another server.";
}

/** Whether the token at `index` is the rest of a path. The server takes `->` for a dot in one. */
function isBehindDot(tokens: readonly Token[], index: number): boolean {
  const before = tokens[index - 1];
  return isSign(before, ".") || (isSign(before, ">") && isSign(tokens[index - 2], "-"));
}

function refusedWord(word: string, before: Token | undefined, after: Token | undefined): string | undefined {
  // Behind a dot every word is a name.
  if (isSign(before, ".")) return undefined;
  if ((word === "INCREMENT" || word === "DECREMENT") && isWord(before, "WITH")) return `WITH ${word} changes rows.`;
  if ((word === "INSERT" || word === "REPLACE") && !isSign(after, "(")) return `${word} changes data.`;
  return REFUSED_WORDS[word];
}

/** Keeps `frames` at `token`, and says what is wrong with the name in front of a parenthesis once it is closed. */
function refusedBracket(tokens: readonly Token[], index: number, token: Token, frames: Frame[]): string | undefined {
  if (token.kind !== "sign") return undefined;
  const top = frames.at(-1);
  if (token.text === "(" || token.text === "{") {
    const name = tokens[index - 1];
    const named = token.text === "(" && (name?.kind === "word" || name?.kind === "name");
    const before = tokens[index - 2];
    // The columns of a JSON_TABLE stand directly in its own parentheses, behind the text of a path.
    if (named && name.text === "COLUMNS" && before?.kind === "string" && top !== undefined) top.columns = true;
    frames.push({
      closes: token.text === "(" ? ")" : "}",
      opened: index,
      ...(named ? { name } : {}),
      afterDot: isBehindDot(tokens, index - 1),
      before,
      columns: false,
      commas: 0,
      second: undefined,
    });
    return undefined;
  }
  if (token.text === "," && top !== undefined) {
    top.commas += 1;
    top.second ??= index + 1;
    return undefined;
  }
  if (token.text !== ")" && token.text !== "}") return undefined;
  if (top?.closes !== token.text) return "The statement holds a parenthesis that closes nothing.";
  frames.pop();
  return top.name === undefined ? undefined : refusedCall(tokens, top, top.name, index);
}

/** Why `name(...)`, which closes at `end`, is not sent. */
function refusedCall(tokens: readonly Token[], frame: Frame, name: Token, end: number): string | undefined {
  const { opened, before, commas, second } = frame;
  // An outer join's mark, a table's or a query's name with its columns, and a type behind AS.
  if (end === opened + 2 && isSign(tokens[opened + 1], "+")) return undefined;
  if (!frame.afterDot && (isWord(before, "AS") || isSign(before, ")"))) return undefined;
  if (!frame.afterDot && isWord(tokens[end + 1], "AS") && isSign(tokens[end + 2], "(")) return undefined;
  const shown = name.text.length > 60 ? `${name.text.slice(0, 60)}...` : name.text;
  const unknown = `${shown}(...) is not a function Studio knows to read only.`;
  if (name.kind !== "word" || frame.afterDot) return unknown;
  if (REFUSED_CALLS.has(name.text)) return `${name.text} changes data or reaches outside the database.`;
  if (name.text === "OVER") return isWord(before, "NULLS") || isCountedFrom(tokens, opened - 3) ? undefined : unknown;
  // The columns of a JSON_TABLE stand behind the text of a path, which nothing else can.
  if (name.text === "COLUMNS") return before?.kind === "string" ? undefined : unknown;
  if (name.text === "JSON_TABLE") return frame.columns ? undefined : unknown;
  if (WINDOWED.has(name.text)) {
    const counts = name.text === "NTH_VALUE" && isCountedFrom(tokens, end + 1);
    return hasWindow(tokens, end + (counts ? 3 : 1)) ? undefined : unknown;
  }
  if (WITH_INTERVAL.has(name.text)) {
    return commas === 1 && second !== undefined && isWord(tokens[second], "INTERVAL") ? undefined : unknown;
  }
  const takes = ARGUMENTS.get(name.text);
  if (takes === undefined) return unknown;
  const count = end === opened + 1 ? 0 : commas + 1;
  if (count >= takes[0] && count <= takes[1]) return undefined;
  return `${name.text}(...) takes another number of arguments, so Studio cannot tell that this one only reads.`;
}

/** Whether `FROM FIRST` or `FROM LAST` stands at `at`, the end of a window an NTH_VALUE counts from. */
const isCountedFrom = (tokens: readonly Token[], at: number): boolean =>
  isWord(tokens[at], "FROM") && (isWord(tokens[at + 1], "FIRST") || isWord(tokens[at + 1], "LAST"));

/** Whether a window stands at `at`: without its parenthesis, each of its words would be a name for the value. */
function hasWindow(tokens: readonly Token[], at: number): boolean {
  const nulls = isWord(tokens[at], "IGNORE") || isWord(tokens[at], "RESPECT");
  if (nulls) return isWord(tokens[at + 1], "NULLS") && isWord(tokens[at + 2], "OVER") && isSign(tokens[at + 3], "(");
  if (isWord(tokens[at], "WITHIN")) return isWord(tokens[at + 1], "GROUP") && isSign(tokens[at + 2], "(");
  return isWord(tokens[at], "OVER") && isSign(tokens[at + 1], "(");
}
