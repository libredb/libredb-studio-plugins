/**
 * The gate in front of every statement of a read-only connection. It is closed: what it cannot tell is a read, it
 * refuses, and nothing is sent.
 *
 * The server's own read-only transaction stands behind it and is not relied on: AWS does not publish what it covers, and
 * UNLOAD, COPY and a function that runs outside the database are not among what its ancestor refuses. So the gate lets
 * a statement call only the server's own reading functions, by name: a user's function can do anything.
 */
import { ACTING_FUNCTIONS, READING_FUNCTIONS } from "./reading-functions";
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
export const BEFORE_BRACKET: ReadonlySet<string> = new Set(
  (
    "IN ANY SOME ALL AND OR NOT ON USING WHERE HAVING WHEN THEN ELSE CASE FROM SELECT DISTINCT UNION INTERSECT " +
    "EXCEPT LIMIT OFFSET AS FOR EXISTS"
  ).split(" "),
);

/** Words that are free to name a function, and stand for themselves only behind one of these. */
const BEHIND: Readonly<Record<string, readonly string[]>> = {
  OVER: [")"],
  BY: ["GROUP", "ORDER", "PARTITION"],
  GROUP: ["WITHIN"],
  SETS: ["GROUPING"],
  VARYING: ["CHARACTER"],
  VERBOSE: ["EXPLAIN"],
};

/** Words the server's ancestor lets a function be named by, and that stand for themselves only behind a value. */
const BEHIND_A_VALUE: ReadonlySet<string> = new Set(["LIKE", "ILIKE", "IS", "BETWEEN", "MINUS"]);
/** The same for those that stand behind a table. */
const BEHIND_A_TABLE: ReadonlySet<string> = new Set(["JOIN", "PIVOT", "UNPIVOT"]);
const BEFORE_JOIN: ReadonlySet<string> = new Set(["INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL"]);
/** Words behind which a value or a table begins, so that none of them is the end of one. */
const NO_END: ReadonlySet<string> = new Set(
  (
    "ALL AND ANY APPROXIMATE ASYMMETRIC BETWEEN BOTH BY CASE COLLATE CROSS DISTINCT ELSE ESCAPE EXCEPT EXISTS " +
    "EXPLAIN FETCH FIRST FOR FROM FULL GROUP GROUPS HAVING ILIKE IN INNER INTERSECT IS JOIN LATERAL LEADING LEFT " +
    "LIKE LIMIT MINUS NATURAL NEXT NOT OFFSET ON ONLY OR ORDER OUTER OVERLAPS PERCENT PIVOT PLACING PRIOR QUALIFY " +
    "RANGE RECURSIVE RIGHT ROW ROWS SELECT SIMILAR SOME SYMMETRIC THEN TO TOP TRAILING UNION UNPIVOT USING VALUES " +
    "VARIADIC VERBOSE WHEN WHERE WITH ZONE"
  ).split(" "),
);

/** The types that take a length and that no function can be named by without quotes. */
export const TYPES: ReadonlySet<string> = new Set(["CHAR", "CHARACTER", "DECIMAL", "NCHAR", "NUMERIC", "VARCHAR"]);

const STARS_OF_A_LIST: ReadonlySet<string> = new Set(["SELECT", "ALL", "DISTINCT", ",", "."]);

/** One statement, asked about its places. */
class Statement {
  private readonly named: readonly boolean[];
  /** Where the bracket is that a closing one at an index closes. */
  private readonly openings = new Map<number, number>();
  /** The places of the queries' names in the WITH the statement begins with. */
  private readonly queries: ReadonlySet<number>;

  constructor(readonly tokens: readonly Token[]) {
    this.named = labels(tokens);
    const open: number[] = [];
    const closings = new Map<number, number>();
    for (const index of tokens.keys()) {
      if (this.at(index) === "(") open.push(index);
      const opening = this.at(index) === ")" ? open.pop() : undefined;
      if (opening === undefined) continue;
      this.openings.set(index, opening);
      closings.set(opening, index);
    }
    this.queries = this.queriesOf(closings);
  }

  /** Where the statement's SELECT, WITH or SHOW is, behind EXPLAIN and any opening brackets. */
  get start(): number {
    let at = 0;
    if (this.at(0) === "EXPLAIN") at = this.at(1) === "VERBOSE" ? 2 : 1;
    while (this.at(at) === "(") at += 1;
    return at;
  }

  private queriesOf(closings: ReadonlyMap<number, number>): ReadonlySet<number> {
    const found = new Set<number>();
    let at = this.start;
    if (this.at(at) !== "WITH") return found;
    if (this.at(at + 1) === "RECURSIVE") at += 1;
    do {
      const name = at + 1;
      const columns = this.at(name + 1) === "(" ? this.plainList(name + 1, false) : name;
      if (columns === undefined || this.at(columns + 1) !== "AS" || this.at(columns + 2) !== "(") break;
      found.add(name);
      at = (closings.get(columns + 2) ?? this.tokens.length) + 1;
    } while (this.at(at) === ",");
    return found;
  }

  /** Whether a value ends at `index`, or, where `isTable`, whether a table can. */
  private endsAt(index: number, isTable: boolean): boolean {
    const token = this.tokens[index];
    if (token === undefined) return false;
    if (token.kind === "word") return this.named[index] === true || !NO_END.has(token.text);
    if (token.kind === "quoted" || (token.kind === "sign" && token.text === ")")) return true;
    if (isTable) return false;
    // A number behind TOP is how many rows are read, and the first value begins behind it.
    return token.kind === "string" || token.text === "]" || (token.kind === "number" && this.at(index - 1) !== "TOP");
  }

  /** Whether the word at `index` is an operator or a join there. */
  private joins(index: number, word: string): boolean {
    const before = this.at(index - 1) ?? "";
    if (BEHIND_A_TABLE.has(word)) return this.endsAt(index - 1, true) || (word === "JOIN" && BEFORE_JOIN.has(before));
    return BEHIND_A_VALUE.has(word) && this.endsAt(before === "NOT" && word !== "MINUS" ? index - 2 : index - 1, false);
  }

  /** Whether the name at `index` is the alias of a query in brackets that a FROM reads. */
  private isAlias(index: number): boolean {
    let opening = this.openings.get(index - 1);
    if (opening === undefined || this.plainList(index + 1, false) === undefined) return false;
    const before = this.at(opening - 1) ?? "";
    while (this.at(opening + 1) === "(") opening += 1;
    const first = this.at(opening + 1);
    return ["FROM", "JOIN", ",", "LATERAL"].includes(before) && (first === "SELECT" || first === "WITH");
  }

  /** Whether the OVER at `index` is behind `f(a) IGNORE NULLS` or RESPECT NULLS, as AWS's r_WF_first_value has it. */
  private isBehindNulls(index: number): boolean {
    const choice = this.at(index - 2);
    return (
      this.at(index - 1) === "NULLS" && (choice === "IGNORE" || choice === "RESPECT") && this.at(index - 3) === ")"
    );
  }

  /**
   * Whether the name at `index` is a column with the sign of an outer join, `a.b(+)`, as AWS's r_WHERE_oracle_outer has
   * it. A plus alone is no value, so nothing is called.
   */
  private isOuterJoined(index: number): boolean {
    const isColumn = this.tokens[index]?.kind === "word" || this.at(index - 1) === ".";
    return isColumn && this.at(index + 2) === "+" && this.at(index + 3) === ")";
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
      if (BEFORE_BRACKET.has(own) || this.joins(index, own)) return true;
      if ((own === "CUBE" || own === "ROLLUP") && before === "BY") return this.at(index - 2) === "GROUP";
      if (TYPES.has(own) && before === "(" && this.at(index - 2) === "CONVERT") {
        return this.plainList(index + 1, true) !== undefined;
      }
      if (Object.hasOwn(BEHIND, own) && before !== undefined && BEHIND[own]?.includes(before)) return true;
      // The type of a CAST stands behind its AS, as any name does.
      if (own === "OVER" && this.isBehindNulls(index)) return true;
      if (own === "VARYING" && this.at(index - 2) === "AS" && this.isWord(index - 1, "CHARACTER")) return true;
      if (own === "EXPLAIN" && index === 0) return true;
      if (own === "EXCLUDE" && before === "*") return STARS_OF_A_LIST.has(this.at(index - 2) ?? "");
    }
    if (this.isReadingFunction(index, kind === "word" ? text : text.toLowerCase() === text ? text.toUpperCase() : "")) {
      return true;
    }
    if (this.queries.has(index) || this.isAlias(index) || this.isOuterJoined(index)) return true;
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
  if (statement.at(0) === "SHOW") return true;
  const first = statement.at(statement.start);
  return first === "SELECT" || first === "WITH";
}

/** What the name at `index` can call though no bracket is behind it: `(a).f` can be `f(a)`, and so can `a.f`. */
function callBehindDot(statement: Statement, index: number, name: string): string | undefined {
  if (statement.at(index - 1) !== ".") return undefined;
  const shown = name.toLowerCase().slice(0, 128);
  if (statement.at(index - 2) === ")") {
    return `This statement holds the name ${shown} behind a bracket and a dot, where it can call a function.`;
  }
  // The server can read a quoted name in lower case too, as one of its settings says.
  if (!ACTING_FUNCTIONS.has(name.toUpperCase())) return undefined;
  return `This statement holds the name ${shown} behind a dot, where it can call the function that acts on the server.`;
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
      return `This statement calls ${called}, which Studio cannot tell is one of Redshift's own reading functions.`;
    }
    const behindDot =
      shows || (kind !== "word" && kind !== "quoted") ? undefined : callBehindDot(statement, index, name);
    if (behindDot !== undefined) return behindDot;
  }
  return undefined;
}
