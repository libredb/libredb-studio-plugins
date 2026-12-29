/**
 * The gate in front of every statement of a read-only connection. It is closed: what it cannot tell is a read, it
 * refuses, and nothing is sent.
 *
 * The server's own read-only transaction stands behind it and is not relied on: AWS does not publish what it covers, and
 * UNLOAD, COPY and a function that runs outside the database are not among what its ancestor refuses. So the gate lets
 * a statement call only the server's own reading functions, by name: a user's function can do anything.
 */
import { READING_FUNCTIONS } from "./reading-functions";
import { labels, readTokens, type Token } from "./tokens";

const NOT_A_READ = "This statement is not one Studio can tell is a read.";

/** Words that write, or run something, wherever they stand. */
const WRITING: ReadonlySet<string> = new Set(
  (
    "INTO INSERT UPDATE DELETE MERGE TRUNCATE CREATE DROP ALTER GRANT REVOKE COPY UNLOAD CALL EXECUTE PREPARE LOCK " +
    "VACUUM SET"
  ).split(" "),
);

/** Words no function can be named by without quotes, since the server reserves them, or since its grammar takes them. */
const BEFORE_BRACKET: ReadonlySet<string> = new Set(
  (
    "IN ANY SOME ALL AND OR NOT ON USING WHERE HAVING WHEN THEN ELSE CASE FROM JOIN SELECT DISTINCT UNION INTERSECT " +
    "EXCEPT MINUS LIMIT OFFSET BETWEEN LIKE ILIKE IS AS PIVOT UNPIVOT FOR EXISTS"
  ).split(" "),
);

/** Words that are free to name a function, and stand for themselves only behind one of these. */
const BEHIND: Readonly<Record<string, readonly string[]>> = {
  OVER: [")"],
  BY: ["GROUP", "ORDER", "PARTITION"],
  GROUP: ["WITHIN"],
  ROLLUP: ["BY"],
  CUBE: ["BY"],
  SETS: ["GROUPING"],
  VARYING: ["CHARACTER"],
  VERBOSE: ["EXPLAIN"],
};

const STARS_OF_A_LIST: ReadonlySet<string> = new Set(["SELECT", "ALL", "DISTINCT", ",", "."]);

/** One statement, asked about its places. */
class Statement {
  private readonly named: readonly boolean[];

  constructor(readonly tokens: readonly Token[]) {
    this.named = labels(tokens);
  }

  /** The bare word or the sign at `index`, unless it is a word that stands for a name there. */
  at(index: number): string | undefined {
    const token = this.tokens[index];
    if (token?.kind === "sign") return token.text;
    return token?.kind === "word" && this.named[index] === false ? token.text : undefined;
  }

  private isWord(index: number, word: string): boolean {
    const token = this.tokens[index];
    return token?.kind === "word" && token.text === word;
  }

  /** Whether the bracket that opens at `index` holds nothing but names, numbers and commas; and where it ends. */
  plainList(index: number, numbers: boolean): number | undefined {
    for (let at = index + 1; at < this.tokens.length; at += 1) {
      const { kind, text } = this.tokens[at] as Token;
      if (text === ")" && kind === "sign") return at;
      const plain = kind === "word" || kind === "quoted" || (kind === "number" && numbers) || text === ",";
      if (!plain) return undefined;
    }
    return undefined;
  }

  /** Whether the name at `index`, with a bracket behind it, calls nothing but a reading function. */
  isHarmless(index: number): boolean {
    const { kind, text } = this.tokens[index] as Token;
    const before = this.at(index - 1);
    const own = this.at(index);
    if (kind === "word" && own !== undefined) {
      if (BEFORE_BRACKET.has(own)) return true;
      if (Object.hasOwn(BEHIND, own) && before !== undefined && BEHIND[own]?.includes(before)) return true;
      // The type of a CAST stands behind its AS, as any name does.
      if (own === "VARYING" && this.at(index - 2) === "AS" && this.isWord(index - 1, "CHARACTER")) return true;
      if (own === "EXPLAIN" && index === 0) return true;
      if (own === "EXCLUDE" && before === "*") return STARS_OF_A_LIST.has(this.at(index - 2) ?? "");
    }
    if (this.isReadingFunction(index, kind === "word" ? text : text.toLowerCase() === text ? text.toUpperCase() : "")) {
      return true;
    }
    // The name of a query of WITH and its columns.
    if (this.at(0) === "WITH" && (before === "WITH" || before === "RECURSIVE" || before === ",")) {
      const end = this.plainList(index + 1, false);
      return end !== undefined && this.at(end + 1) === "AS" && this.at(end + 2) === "(";
    }
    // A type with its length, or an alias with its columns.
    return (before === "AS" || before === "::") && this.plainList(index + 1, true) !== undefined;
  }

  private isReadingFunction(index: number, name: string): boolean {
    if (!READING_FUNCTIONS.has(name)) return false;
    if (this.at(index - 1) !== ".") return true;
    const schema = this.tokens[index - 2];
    const isCatalog = schema?.text === (schema?.kind === "word" ? "PG_CATALOG" : "pg_catalog");
    return isCatalog && schema.kind !== "string" && this.at(index - 3) !== ".";
  }
}

/** Whether the statement begins as a read does. */
function beginsAsRead(statement: Statement): boolean {
  let at = 0;
  if (statement.at(0) === "SHOW") return true;
  if (statement.at(0) === "EXPLAIN") at = statement.at(1) === "VERBOSE" ? 2 : 1;
  while (statement.at(at) === "(") at += 1;
  const first = statement.at(at);
  return first === "SELECT" || first === "WITH";
}

/** Why `text` is not sent on a read-only connection, or nothing where it is a read. */
export function refuseWrite(text: string): string | undefined {
  const { tokens, unread } = readTokens(text);
  if (unread !== undefined) return unread;
  const statement = new Statement(tokens);
  if (!beginsAsRead(statement)) return NOT_A_READ;
  const shows = statement.at(0) === "SHOW";
  for (const [index, { kind, text: name }] of tokens.entries()) {
    const own = statement.at(index);
    if (own === ";" && index < tokens.length - 1) return "This text holds more than one statement.";
    if (kind === "word" && own !== undefined && WRITING.has(own)) {
      return `This statement holds the word ${own}, which no read needs. Where it is a name, write it in double quotes.`;
    }
    if (own === "DISTINCT" && statement.at(index + 1) === "ON") return NOT_A_READ;
    // SHOW names a procedure with the types of its arguments, and calls nothing.
    const isCalled = (kind === "word" || kind === "quoted") && statement.at(index + 1) === "(" && !shows;
    if (isCalled && !statement.isHarmless(index)) {
      // The server reads a name without quotes in lower case.
      const called = (kind === "word" ? name.toLowerCase() : name).slice(0, 128);
      return `This statement calls ${called}, which is not one of Redshift's own reading functions.`;
    }
  }
  return undefined;
}
