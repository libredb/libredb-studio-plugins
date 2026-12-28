/**
 * The read-only gate of the editor. No server here has a read-only setting for one session, so while read-only mode
 * holds the package reads the statement itself and sends only what it can tell is a read.
 *
 * The rule is an allowlist: a character, a word or a form the reader does not know is refused, never passed on. The
 * servers do not all read a text alike (Hive, Spark behind Kyuubi and Impala each have a lexer of their own, and a
 * setting changes some of it), so a text they could cut into words at different places is refused too, since a write
 * could then stand where this reader sees a string or a comment. A refused name can be written in backticks.
 *
 * What a function does is not in the text. The few of the servers' own that reach outside the query are refused by name;
 * one an administrator installed is not known here.
 */

type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A quoted name or string, its text without the quotes. */
  | { readonly kind: "name" | "string"; readonly text: string }
  | { readonly kind: "sign"; readonly text: string };

/** What a statement may start with, after opening parentheses. */
const FIRST_WORDS: ReadonlySet<string> = new Set([
  "SELECT",
  "WITH",
  "FROM",
  "VALUES",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "EXPLAIN",
  "USE",
]);

/** The words that may stand between EXPLAIN and the statement it explains. */
const EXPLAIN_WORDS: ReadonlySet<string> = new Set([
  "ANALYZE",
  "EXTENDED",
  "FORMATTED",
  "CBO",
  "COST",
  "JOINCOST",
  "AST",
  "DEPENDENCY",
  "AUTHORIZATION",
  "LOCKS",
  "CODEGEN",
]);

/** What EXPLAIN may explain: Hive's EXPLAIN ANALYZE runs it. */
const EXPLAINED_WORDS: ReadonlySet<string> = new Set(["SELECT", "WITH", "FROM", "VALUES"]);

/** Words of a write wherever they stand: every server writes from a WITH, and Hive and Spark from a FROM. */
const WRITE_WORDS: ReadonlySet<string> = new Set([
  "INSERT",
  "INTO",
  "UPSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "OVERWRITE",
  "DIRECTORY",
]);

/**
 * The servers' own functions that run code, evaluate or compile a text, read a file of the server, start a query of
 * their own or send a text to another service, and Spark's IDENTIFIER, which makes any string the name of the function
 * that is called. Every function `SHOW FUNCTIONS` lists on Hive 4.2.1, Impala 4.5.3 and Spark 3.5.9 is held to be one of
 * these or harmless (`tests/helpers/harmless-functions.ts`); `try_reflect` is a later Spark's.
 */
const REFUSED_CALLS: ReadonlySet<string> = new Set([
  "REFLECT",
  "REFLECT2",
  "JAVA_METHOD",
  "TRY_REFLECT",
  "MATCHPATH",
  "GET_SQL_SCHEMA",
  "IN_FILE",
  "GET_SPLITS",
  "GET_LLAP_SPLITS",
  "AI_GENERATE_TEXT",
  "AI_GENERATE_TEXT_DEFAULT",
  "IDENTIFIER",
  "XPATH",
  "XPATH_BOOLEAN",
  "XPATH_DOUBLE",
  "XPATH_FLOAT",
  "XPATH_INT",
  "XPATH_LONG",
  "XPATH_NUMBER",
  "XPATH_SHORT",
  "XPATH_STRING",
]);

const SPACE = /[ \t\n\r]/;
/**
 * What may stand directly before `--` for it to start a comment: white space, a sign that ends a token on every server,
 * or the end of a string, a name or a block comment. Hive reads `_a--` as the name of a character set, which may hold
 * dashes, points and colons, where the other servers read a comment.
 */
const BEFORE_LINE_COMMENT = /[\s()[\],;*/'"`]/;
const WORD_START = /[A-Za-z0-9_]/;
/** A run of digits, with its exponent or a type's letters. */
const NUMBER = /^[0-9]+(?:[eE][0-9]+|[A-Za-z]{1,2})?$/;
const SIGNS = "()[],.*+-/%=<>!&|^~:;";
/** What the body of a hint may hold. Impala reads a hint as code, so a quote or a comment in it would hide the rest. */
const HINT_BODY = /^\s*\+[A-Za-z0-9_\s,().]*$/;
const LOOKS_LIKE_HINT = /^\s*\+/;

/** The tokens of `text`, or undefined where the servers could read it in more than one way. */
function tokensOf(text: string): readonly Token[] | undefined {
  // Hive puts a variable's text in the place of `${...}` before it parses, inside a string too.
  if (text.includes("${")) return undefined;
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    const pair = text.slice(at, at + 2);
    if (SPACE.test(char)) {
      at += 1;
    } else if (pair === "--") {
      if (at > 0 && !BEFORE_LINE_COMMENT.test(text[at - 1] as string)) return undefined;
      const line = text.indexOf("\n", at);
      const end = line === -1 ? text.length : line;
      const body = text.slice(at + 2, end).replace(/\r$/, "");
      // A carriage return ends the comment on Hive and Impala, a backslash before the line's end goes on with it on Spark.
      if (body.includes("\r") || body.endsWith("\\") || hidesInHint(body)) return undefined;
      at = end;
    } else if (pair === "/*") {
      const close = text.indexOf("*/", at + 2);
      if (close === -1) return undefined;
      const body = text.slice(at + 2, close);
      // Hive and Spark nest block comments, Impala does not. In `/*/` the star that closes for one opens for the others.
      if (text.slice(at + 2, close + 1).includes("/*") || hidesInHint(body)) return undefined;
      at = close + 2;
    } else if (pair === "*/") {
      return undefined;
    } else if (char === "'" || char === '"' || char === "`") {
      const end = closingQuote(text, at, char);
      if (end === undefined) return undefined;
      tokens.push({ kind: char === "'" ? "string" : "name", text: text.slice(at + 1, end) });
      at = end + 1;
    } else if (WORD_START.test(char)) {
      let end = at + 1;
      while (end < text.length && WORD_START.test(text[end] as string)) end += 1;
      const word = text.slice(at, end);
      const next = text[end];
      // Spark reads `r'...'` as a string without escapes, the others as a name and a string.
      if (/^r$/i.test(word) && (next === "'" || next === '"')) return undefined;
      if (/^[0-9]/.test(word) && !isNumber(text, word, end)) return undefined;
      tokens.push({ kind: "word", text: word.toUpperCase() });
      at = end;
    } else if (pair === ":/") {
      // Spark reads `a://b--c` as one name, and nothing the servers run has these two signs together.
      return undefined;
    } else if (SIGNS.includes(char)) {
      tokens.push({ kind: "sign", text: char });
      at += 1;
    } else {
      return undefined;
    }
  }
  return tokens;
}

/**
 * Whether `word`, which starts with a digit and ends at `end`, is a number alone, with what follows its point. Hive ends
 * a number where its form ends, so `1.5INSERT` and `1.e5INSERT` are a number and a keyword to it.
 */
function isNumber(text: string, word: string, end: number): boolean {
  if (!NUMBER.test(word)) return false;
  if (text[end] !== ".") return true;
  const next = text[end + 1];
  return next === undefined || !/[A-Za-z_]/.test(next);
}

function hidesInHint(body: string): boolean {
  return LOOKS_LIKE_HINT.test(body) && !HINT_BODY.test(body);
}

/** Where the quote that opened at `at` closes, or undefined where it does not, or not in the same place for all. */
function closingQuote(text: string, at: number, quote: string): number | undefined {
  for (let index = at + 1; index < text.length; index++) {
    const char = text[index];
    if (char === quote) return index;
    if (char !== "\\") continue;
    // A backslash escapes in a string. In a name it does on Impala alone, and a double quote opens a name where the
    // server is set so.
    if (quote === "`" || (quote === '"' && text[index + 1] === '"')) return undefined;
    index += 1;
  }
  return undefined;
}

/** The first word of a read, or undefined for a text that is not one this reader can tell is a read. */
function readKind(text: string): string | undefined {
  const all = tokensOf(text);
  if (all === undefined) return undefined;
  const end = all.findIndex((token) => token.kind === "sign" && token.text === ";");
  if (end !== -1 && end !== all.length - 1) return undefined;
  const tokens = end === -1 ? all : all.slice(0, end);

  let start = 0;
  while (isSign(tokens[start], "(")) start += 1;
  const first = tokens[start];
  if (first?.kind !== "word" || !FIRST_WORDS.has(first.text)) return undefined;
  if (first.text === "EXPLAIN" && !explainsRead(tokens, start + 1)) return undefined;

  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    if (token.kind === "word") {
      if (WRITE_WORDS.has(token.text)) return undefined;
      // TRANSFORM, MAP and REDUCE name the program they run after USING. A double quote may open a string or a name.
      if (token.text === "USING" && (next?.kind === "string" || next?.kind === "name")) return undefined;
    }
    if (token.kind !== "sign" && isSign(next, "(") && REFUSED_CALLS.has(calledName(token.text))) return undefined;
  }
  return first.text;
}

/** The function a name in front of a parenthesis calls, without a database written inside the same quotes. */
function calledName(text: string): string {
  return text
    .slice(text.lastIndexOf(".") + 1)
    .trim()
    .toUpperCase();
}

function isSign(token: Token | undefined, sign: string): boolean {
  return token?.kind === "sign" && token.text === sign;
}

function explainsRead(tokens: readonly Token[], from: number): boolean {
  let at = from;
  for (;;) {
    const token = tokens[at];
    if (isSign(token, "(")) return explainsParenthesised(tokens, at);
    if (token?.kind !== "word") return false;
    if (EXPLAINED_WORDS.has(token.text)) return true;
    if (!EXPLAIN_WORDS.has(token.text)) return false;
    at += 1;
  }
}

function explainsParenthesised(tokens: readonly Token[], from: number): boolean {
  let at = from;
  while (isSign(tokens[at], "(")) at += 1;
  const token = tokens[at];
  return token?.kind === "word" && EXPLAINED_WORDS.has(token.text);
}

/** Why read-only mode does not send `statement`, or undefined for a statement the package can tell is a read. */
export function refuseWrite(statement: string): string | undefined {
  return readKind(statement) === undefined ? "This statement is not one Studio can tell is a read." : undefined;
}

/** Whether `statement` leaves the session as it found it, so another run may use it: a read that is no USE. */
export function leavesSessionAsItWas(statement: string): boolean {
  const kind = readKind(statement);
  return kind !== undefined && kind !== "USE";
}
