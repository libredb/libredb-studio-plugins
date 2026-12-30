/**
 * What the text of a run is, read token by token as the server reads it: comments of three forms, two quotes for names,
 * one for texts, each with backslashes, and texts between two equal `$tag$`. A word inside a comment or a text is none.
 */
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import manifest from "../libredb-provider.json" with { type: "json" };

const GRAMMAR = grammarFromFacts(manifest.engines[0]!.sqlText.grammar as unknown as GrammarFacts);

/** What a statement is by its first word: a read of rows, a question about the server, an INSERT, or anything else. */
export type StatementKind = "read" | "show" | "insert" | "other";

export interface Token {
  /** A bare word, a name in quotes, a text, or one character of anything else. */
  readonly kind: "word" | "name" | "text" | "mark";
  /** The word or the character as written, or what stands between the quotes. */
  readonly value: string;
  /** Where it starts in the text, and where what follows it does. */
  readonly at: number;
  readonly end: number;
}

/** What the server skips between two tokens beside comments. */
const SPACE = /[\s\p{Cc}\p{Cf}\p{Zs}]/u;
/** A word; a `$` that opens no text is a part of one, but of none that begins with a digit. */
const WORD = /[A-Za-z_$][\w$]*|\d\w*/y;

/** What stands between the quotes of `quoted`, without the backslashes and with each doubled quote once. */
const unquoted = (quoted: string): string => {
  const quote = quoted[0] as string;
  return quoted
    .slice(1, -1)
    .replaceAll(/\\([\s\S])/g, "$1")
    .replaceAll(`${quote}${quote}`, quote);
};

/** The end of the text that a `$` at `at` opens, and the length of its tag, or undefined where it opens none. */
function dollarText(text: string, at: number): { readonly end: number; readonly tag: number } | undefined {
  const tagEnd = text.indexOf("$", at + 1);
  if (tagEnd === -1) return undefined;
  const tag = text.slice(at, tagEnd + 1);
  const closes = text.indexOf(tag, tagEnd + 1);
  return closes === -1 ? undefined : { end: closes + tag.length, tag: tag.length };
}

/** How often an opening without its close is looked for: each look reads the text to its end. */
const MAX_UNCLOSED = 1_000;

/** `gaveUp` is called where the text holds so many of them that what follows is read as code, texts and comments too. */
export function* tokensOf(text: string, gaveUp?: () => void): Generator<Token> {
  let unclosed = 0;
  for (let at = 0; at < text.length;) {
    const first = text[at] as string;
    if (unclosed === MAX_UNCLOSED) {
      // Everything behind is code to look through.
      gaveUp?.();
    } else if (first === "$") {
      const found = dollarText(text, at);
      if (found !== undefined) {
        yield { kind: "text", value: text.slice(at + found.tag, found.end - found.tag), at, end: found.end };
        at = found.end;
        continue;
      }
      unclosed += 1;
    } else if (first !== "[") {
      // What stands in brackets is code, where the SDK's reader answers it as one span.
      const span = readSqlSpan(text, at, GRAMMAR);
      if (span !== null) {
        // What opens and never closes is code to look through, and the server refuses it.
        const end = span.terminated ? span.end : at + 1;
        if (!span.terminated) {
          unclosed += 1;
          yield { kind: "mark", value: first, at, end };
        } else if (span.kind === "string") yield { kind: "text", value: unquoted(text.slice(at, end)), at, end };
        else if (span.kind === "quoted-identifier")
          yield { kind: "name", value: unquoted(text.slice(at, end)), at, end };
        at = end;
        continue;
      }
    }
    WORD.lastIndex = at;
    const word = WORD.exec(text)?.[0];
    const end = at + (word?.length ?? 1);
    if (word !== undefined) yield { kind: "word", value: word, at, end };
    else if (!SPACE.test(first)) yield { kind: "mark", value: first, at, end };
    at = end;
  }
}

export const isMark = (token: Token | undefined, value: string): boolean =>
  token?.kind === "mark" && token.value === value;

const KINDS: Readonly<Record<string, StatementKind>> = Object.freeze({
  SELECT: "read",
  WITH: "read",
  SHOW: "show",
  DESCRIBE: "show",
  DESC: "show",
  EXISTS: "show",
  EXPLAIN: "show",
  INSERT: "insert",
});

export interface Statement {
  readonly text: string;
  readonly tokens: readonly Token[];
  /** The first word behind comments and `(`, in upper case; empty where another token stands there. */
  readonly word: string;
  readonly kind: StatementKind;
  /** Whether the tokens are the server's to the end of the text. */
  readonly readWhole: boolean;
}

export function readStatement(text: string): Statement {
  let readWhole = true;
  const tokens = [...tokensOf(text, () => (readWhole = false))];
  const first = tokens.find((token) => !isMark(token, "("));
  const word = first?.kind === "word" ? first.value.toUpperCase() : "";
  const kind = Object.hasOwn(KINDS, word) ? (KINDS[word] as StatementKind) : "other";
  return { text, tokens, word, kind, readWhole };
}

/** Whether the text asks for rows as they come: `query_mode = 'streaming'` stands in it as code. */
export function asksForNewRows(tokens: readonly Token[]): boolean {
  return tokens.some(({ kind, value }, at) => {
    if ((kind !== "word" && kind !== "name") || value !== "query_mode" || !isMark(tokens[at + 1], "=")) return false;
    const given = tokens[isMark(tokens[at + 2], "=") ? at + 3 : at + 2];
    return given?.kind === "text" && given.value.toLowerCase() === "streaming";
  });
}

export const holdsEmit = (tokens: readonly Token[]): boolean =>
  tokens.some(({ kind, value }) => kind === "word" && value.toUpperCase() === "EMIT");

/** Whether anything stands behind the first `;`, but for another one. */
export function holdsAnother(tokens: readonly Token[]): boolean {
  const ends = tokens.findIndex((token) => isMark(token, ";"));
  return ends !== -1 && tokens.slice(ends).some((token) => !isMark(token, ";"));
}

/** A name in front of a `(`. */
export interface Call {
  /** In lower case. */
  readonly name: string;
  /** Whether a database stands in front of it, as only a view has one. */
  readonly qualified: boolean;
  /** Whether it stands between quotes with a backslash, which the server may read as another name than this package. */
  readonly escaped: boolean;
  /** Whether it stands in the place of a table: behind FROM, JOIN, DESCRIBE or a comma between tables. */
  readonly asTable: boolean;
  /** Whether each argument is a `name = value`, as a view with parameters is given them. */
  readonly named: boolean;
}

/** Whether what stands behind `at` begins with `name =`. */
const isNamed = (tokens: readonly Token[], at: number): boolean =>
  (tokens[at + 1]?.kind === "word" || tokens[at + 1]?.kind === "name") && isMark(tokens[at + 2], "=");

const wordOf = (token: Token | undefined): string => (token?.kind === "word" ? token.value.toUpperCase() : "");
const isOneOf = (words: string): ((token: Token | undefined) => boolean) => {
  const all = new Set(words.split(" "));
  return (token) => all.has(wordOf(token));
};
/** What a table follows. */
const LEADS_TO_TABLE = isOneOf("FROM JOIN DESCRIBE DESC TABLE STREAM OVERRIDE");
/** What ends the tables of a SELECT, by itself or with a BY behind it. */
const ENDS_TABLES = isOneOf("WHERE PREWHERE HAVING LIMIT");
const ENDS_TABLES_WITH_BY = isOneOf("GROUP ORDER PARTITION SHUFFLE");
/** What the SELECT of a further query stands behind. */
const LEADS_TO_QUERY = isOneOf("UNION INTERSECT EXCEPT ALL DISTINCT");

/** What is known of a bracket that is open, or of the text around all. */
interface Level {
  /** Whether tables are named in it now. */
  inTables: boolean;
  /** Whether what stands in it now is the condition of a JOIN, which a comma ends. */
  inCondition: boolean;
  /** Whether a FROM in it may be one of a function's own, as in `extract(year FROM x)`. */
  ofFunction: boolean;
  /** The call whose arguments these are. */
  readonly call?: { named: boolean } | undefined;
}

/**
 * Every name in front of a `(`, as a function's, a table function's or a view's. Where a word may be a name as well as
 * the end of the tables, it is taken as a name: then more stands in the place of a table, and none is missed.
 */
export function callsOf({ text, tokens }: Pick<Statement, "text" | "tokens">): readonly Call[] {
  const calls: Call[] = [];
  /** The call whose bracket opens next. */
  let called: Level["call"];
  const open: Level[] = [{ inTables: LEADS_TO_TABLE(tokens[0]), inCondition: false, ofFunction: false }];
  /** Whether the token at `at` is a name by its place among tables, whatever word it is. */
  const isName = (at: number): boolean => {
    const before = tokens[at - 1];
    return isMark(before, ".") || isMark(before, ",") || wordOf(before) === "AS" || LEADS_TO_TABLE(before);
  };
  for (const [at, token] of tokens.entries()) {
    const [here, before, next] = [open.at(-1)!, tokens[at - 1], tokens[at + 1]];
    const word = wordOf(token);
    if (isMark(token, "(") || isMark(token, "[")) {
      // Brackets around tables hold tables: FROM (a, b).
      const holdsTables = isMark(token, "(") && (isMark(before, "(") || isMark(before, ",") || LEADS_TO_TABLE(before));
      const isCall = before?.kind === "name" || (before?.kind === "word" && !LEADS_TO_TABLE(before));
      open.push({
        inTables: here.inTables && holdsTables,
        inCondition: false,
        ofFunction: isCall,
        call: called,
      });
      if (called !== undefined) called.named = isNamed(tokens, at);
      called = undefined;
    } else if (isMark(token, ")") || isMark(token, "]")) {
      if (open.length > 1) open.pop();
    } else if (isMark(token, ",")) {
      here.inCondition = false;
      if (here.call !== undefined) here.call.named &&= isNamed(tokens, at);
    } else if ((word === "FROM" || word === "JOIN") && (isMark(next, ",") || isMark(next, ")"))) {
      // No table follows it, so it is a name: `min(at) AS from, max(at) AS to`.
    } else if (word === "FROM") {
      if (!here.ofFunction || isMark(before, "(")) [here.inTables, here.inCondition] = [true, false];
    } else if (word === "JOIN") {
      const isOfArrays = wordOf(before) === "ARRAY" && !isName(at - 1);
      [here.inTables, here.inCondition] = [!isOfArrays, false];
    } else if (word === "OVERRIDE" && at === 2) here.inTables = true;
    else if (word === "SELECT" || word === "WITH") {
      here.ofFunction = false;
      if (before === undefined || isMark(before, "(") || (LEADS_TO_QUERY(before) && !isName(at - 1))) {
        here.inTables = false;
      }
    } else if (word === "ON" || word === "USING") here.inCondition = true;
    else if ((ENDS_TABLES(token) || (ENDS_TABLES_WITH_BY(token) && wordOf(next) === "BY")) && !isName(at)) {
      here.inTables = false;
    }
    if ((token.kind !== "word" && token.kind !== "name") || !isMark(next, "(")) continue;
    let first = at;
    while (isMark(tokens[first - 1], ".") && first >= 2) first -= 2;
    const leads = tokens[first - 1];
    const call = {
      name: token.value.toLowerCase(),
      qualified: first !== at,
      escaped: token.kind === "name" && text.slice(token.at, token.end).includes("\\"),
      asTable:
        here.inTables && !here.inCondition && (isMark(leads, ",") || isMark(leads, "(") || LEADS_TO_TABLE(leads)),
      named: false,
    };
    calls.push(call);
    called = call;
  }
  return calls;
}

/** What a text sets for itself behind SETTINGS. */
export interface Setting {
  readonly name: string;
  /** Whether the name stands between quotes with a backslash, as in `Call`. */
  readonly escaped: boolean;
  /** What it is given: a number or a word that stands for one, a text between quotes, or anything else. */
  readonly value: "number" | "text" | "other";
}

/** A number as the server writes one, or a word it reads as one. `default` is none: a text may stand behind it. */
const NUMBER =
  /[-+]?(?:0x[\da-f]+|0b[01]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[-+]?\d+)?|inf(?:inity)?|nan)|true|false|null/iy;

/** What ends a value that was read whole, beside a word and the end of the text. */
const isBehindValue = (token: Token | undefined): boolean =>
  token?.kind !== "mark" || isMark(token, ",") || isMark(token, ")") || isMark(token, ";");

/** Every setting of the text, those of a query inside of another one too. */
export function settingsOf({ text, tokens }: Pick<Statement, "text" | "tokens">): readonly Setting[] {
  const settings: Setting[] = [];
  for (const [start, each] of tokens.entries()) {
    if (wordOf(each) !== "SETTINGS") continue;
    for (let at = start + 1; ; at += 1) {
      const name = tokens[at];
      if (name === undefined || (name.kind !== "word" && name.kind !== "name")) break;
      at += 1;
      const isGiven = isMark(tokens[at], "=");
      // One without a value stands in a list, or it is no setting: `SELECT settings AS a`.
      if (!isGiven && !isMark(tokens[at], ",")) break;
      let value: Setting["value"] = "number";
      if (isGiven) {
        // The server takes `==` as well.
        at += isMark(tokens[at + 1], "=") ? 2 : 1;
        const given = tokens[at];
        NUMBER.lastIndex = given?.at ?? text.length;
        const end = NUMBER.test(text) ? NUMBER.lastIndex : 0;
        if (given !== undefined) at += 1;
        while (at < tokens.length && tokens[at]!.at < end) at += 1;
        value = tokens[at - 1]!.end === end ? "number" : given?.kind === "text" ? "text" : "other";
        if (!isBehindValue(tokens[at])) value = "other";
      }
      settings.push({
        name: name.value,
        escaped: name.kind === "name" && text.slice(name.at, name.end).includes("\\"),
        value,
      });
      if (!isMark(tokens[at], ",")) break;
    }
  }
  return settings;
}
