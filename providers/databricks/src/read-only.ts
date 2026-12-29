/**
 * The read-only check. A connection has no session Databricks holds to reading, so on a read-only one the package reads
 * the statement itself and sends only what it can tell is a read.
 *
 * It is closed: a statement begins with one of the words below, holds none of the words no read needs, and calls only
 * functions of a list (read-functions.ts), or it is refused. A name is a call where a bracket stands behind it and a
 * call can stand there. Databricks keeps almost no word for itself, so a function may be named as a keyword is, and a
 * keyword with a bracket passes only where the language has it. What the documents leave open for two readers of the
 * text is refused as well. What a view does is not in the text (docs/databricks.md).
 */
import { readSqlWord } from "@libredb/provider-sdk/sql";
import { OPTIONS_RULES, type OptionsRule, READ_FUNCTIONS, REFUSED_FUNCTIONS } from "./read-functions";
import { isTrivia, spanAt } from "./reading";

const ENDING = "and this connection is read-only. Nothing was sent.";
export const NOT_A_READ = `This statement is not one this package can tell is a read, ${ENDING}`;
export const SEVERAL = `The text holds more than one statement, ${ENDING}`;
const TWO_READINGS =
  "Databricks and Studio could read this text differently, so it is not run on a read-only connection.";
const QUOTED_CALL = `A bracket stands behind a text, which calls a function where the text is read as a name, ${ENDING}`;
const PROGRAM = `The statement gives its rows to a program, ${ENDING}`;
const COMPUTED = `The statement computes a name with IDENTIFIER, ${ENDING} Write the name itself.`;
const A_PATH = `The statement reads files by their path, ${ENDING}`;
const TABLE_OPTIONS = `The statement gives options to a table with WITH, ${ENDING}`;
const ROW_PATTERN = `The statement holds MATCH_RECOGNIZE, whose conditions this package does not read, ${ENDING}`;
const OPTIONS = `The options of a function have to be written as map('name', 'value') with texts alone and names that lead to no address, path or secret, ${ENDING}`;
/** The most brackets open at once: many times what a statement somebody wrote has. */
const MAX_BRACKETS = 10_000;
const TOO_DEEP = `The statement has more than ${MAX_BRACKETS.toLocaleString("en-US")} brackets in each other, ${ENDING}`;
const PIPE_DROP = "Write |> SELECT with the columns to keep. Nothing was sent.";

const wordsOf = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

const FIRST = wordsOf("SELECT WITH VALUES TABLE FROM SHOW DESCRIBE DESC");
const EXPLAIN_WORDS = wordsOf("EXTENDED CODEGEN COST FORMATTED");
/** The words no read needs; a column of such a name stands in backticks or behind a dot. */
const NEVER = wordsOf(`
  INSERT UPDATE DELETE MERGE INTO OVERWRITE CREATE ALTER DROP TRUNCATE CALL EXECUTE GRANT REVOKE
`);
/** The words an expression or a table can stand behind, so that a name with a bracket behind one of them is a call. */
const BEFORE_OPERAND = wordsOf(`
  AGGREGATE ALL AND ANTI ANY AS BETWEEN BOTH BY CASE DESC DESCRIBE DISTINCT DIV ELSE ESCAPE EXCEPT EXISTS EXPLAIN EXTEND
  FOR FROM HAVING ILIKE IN INTERSECT INTERVAL IS JOIN LATERAL LEADING LIKE LIMIT MINUS NOT OF OFFSET ON OR OUTER PLACING
  QUALIFY REGEXP RETURN RLIKE SELECT SEMI SET SHOW SOME STREAM TABLE THEN TO TRAILING UNION USING VALUES VIEW WHEN WHERE
  WITH
`);
/** The words that take a bracket and call nothing where an expression or a table has ended before them. */
const BEHIND_OPERAND = wordsOf(`
  AND AS BETWEEN BY DIV ELSE ESCAPE EXCEPT FOR FROM GROUP HAVING ILIKE IN INTERSECT JOIN LATERAL LIKE LIMIT MINUS
  NULLS OFFSET ON OR OVER PARTITION PIVOT QUALIFY REGEXP REPEATABLE RLIKE SELECT SETS TABLESAMPLE THEN UNION UNPIVOT
  USING VALUES WHEN WHERE
`);
const BEHIND_PIPE = wordsOf(`
  EXCEPT EXTEND INTERSECT JOIN LIMIT MINUS PIVOT SELECT TABLESAMPLE UNION UNPIVOT WHERE
`);
const SET_OPERATORS = wordsOf("UNION EXCEPT INTERSECT MINUS");
const QUERY_WORDS = wordsOf("SELECT VALUES TABLE FROM");
/** What the query in LATERAL's bracket begins with; anything else there is the argument of a function of that name. */
const LATERAL_QUERY = wordsOf("SELECT WITH VALUES FROM");
/** The names of types that take a length and are no functions. */
const TYPES = wordsOf("VARCHAR CHARACTER NUMERIC DEC GEOGRAPHY GEOMETRY TIMESTAMP_NTZ TIMESTAMP_LTZ");
/** What a file is read as where its path stands behind it as a name. */
const FILE_FORMATS = wordsOf("AVRO BINARYFILE CSV DELTA ICEBERG JSON LIBSVM ORC PARQUET TEXT XML");

const HINT = /^\+[A-Za-z0-9_\s,().]*$/;
const NUMBER = /^\d+(?:E\d*)?(?:L|S|Y|F|D|BD)?$/;
const PLAIN_TEXT = /^(?:'[^'\\]*'|"[^"\\]*")$/;
const SHOWN_NAME = /^\w{1,64}$/;

/** What ends the reading with a sentence for the user. */
class Refusal extends Error {}

const twoReadings = (change: string): Refusal => new Refusal(`${TWO_READINGS} ${change} Nothing was sent.`);

const [WORD, SIGN, NAME, TEXT] = [0, 1, 2, 3];

/** The statement cut into words in upper case, signs, names in backticks and texts, kept side by side for a long one. */
class Tokens {
  readonly texts: string[] = [];
  private readonly kinds: number[] = [];
  private depth = 0;

  constructor(statement: string) {
    for (let at = 0; at < statement.length;) at = this.take(statement, at);
  }

  get length(): number {
    return this.texts.length;
  }

  is(index: number, kind: number, text?: string): boolean {
    return this.kinds[index] === kind && (text === undefined || this.texts[index] === text);
  }

  sign(index: number, text: string): boolean {
    return this.is(index, SIGN, text);
  }

  /** The word at `index`, or an empty text where none stands there or it is a name behind a dot. */
  word(index: number): string {
    return this.is(index, WORD) && !this.sign(index - 1, ".") ? (this.texts[index] as string) : "";
  }

  pop(): void {
    this.texts.pop();
    this.kinds.pop();
  }

  private add(kind: number, text: string): void {
    this.kinds.push(kind);
    this.texts.push(text);
  }

  private take(statement: string, at: number): number {
    const span = spanAt(statement, at);
    if (span !== null) {
      const { end, kind, terminated } = span;
      if (kind === "dollar-string") throw twoReadings("Write the text in single quotes instead of $$.");
      if (!terminated) throw twoReadings("Close the quote or the comment that is open.");
      const body = statement.slice(at, end);
      if (isTrivia(span)) checkRoom(kind, body);
      else if (body[0] === "`") this.addName(body.slice(1, -1).replaceAll("``", "`"));
      else {
        if (body[0] === '"' && (body.includes("\\") || body.includes("'"))) {
          throw twoReadings("Write the text in single quotes.");
        }
        if (this.sign(this.length - 1, ".")) throw new Refusal(A_PATH);
        this.add(TEXT, body);
      }
      return end;
    }
    const word = readSqlWord(statement, at) ?? numberAt(statement, at);
    if (word === null) {
      const sign = statement[at] as string;
      if (sign === "/" && statement[at - 1] === "*") throw twoReadings("Take the comment out.");
      if (!/[!-~]/.test(sign) || "\\`$#".includes(sign)) {
        throw twoReadings("Take out the character that stands outside of quotes, or put the name in backticks.");
      }
      if (sign === "(" && (this.depth += 1) > MAX_BRACKETS) throw new Refusal(TOO_DEEP);
      if (sign === ")") this.depth -= 1;
      this.add(SIGN, sign);
      return at + 1;
    }
    if (!/^[A-Z0-9_]+$/.test(word.text)) throw twoReadings("Put a name with other letters than A to Z in backticks.");
    this.addWord(word.text);
    return word.end;
  }

  /** A number and a name that touch are cut apart by some readers and not by others. */
  private addWord(text: string): void {
    const last = this.length - 1;
    const afterPoint = this.sign(last, ".") && this.is(last - 1, WORD) && /^\d/.test(this.texts[last - 1] as string);
    if (/^\d/.test(text) ? !NUMBER.test(text) : afterPoint && !/^(?:E\d*|F|D|BD)$/.test(text)) {
      throw twoReadings("Put a space behind a number, and a name that begins with a digit in backticks.");
    }
    this.add(WORD, text);
  }

  private addName(name: string): void {
    const last = this.length - 1;
    const isFile =
      this.sign(last, ".") &&
      !this.sign(last - 2, ".") &&
      FILE_FORMATS.has((this.texts[last - 1] as string | undefined)?.toUpperCase() ?? "");
    if (name.includes("/") || isFile) throw new Refusal(A_PATH);
    this.add(NAME, name);
  }
}

/** A digit at `at` with every letter and digit that touches it, which `readSqlWord` starts no word with. */
function numberAt(statement: string, at: number): { readonly text: string; readonly end: number } | null {
  let end = at;
  if (/\d/.test(statement[at] as string)) while (/\w/.test(statement[end] ?? "")) end += 1;
  return end === at ? null : { text: statement.slice(at, end).toUpperCase(), end };
}

/** Refuses a comment, or room between two words, that ends elsewhere for another reader. */
function checkRoom(kind: string, body: string): void {
  if (kind === "whitespace") {
    if (/[^ \t\r\n]/.test(body)) throw twoReadings("Use plain spaces and line ends outside of quotes.");
    return;
  }
  if (kind === "line-comment") {
    if (/\\\r?(?:\n|$)/.test(body) || /\r(?!\n|$)/.test(body)) throw twoReadings("Take the comment out.");
    return;
  }
  const inside = body.slice(2, -2);
  if (inside.includes("/*") || inside.includes("*/")) throw twoReadings("Take the comment inside the comment out.");
  const hint = inside.trimStart();
  if (hint.startsWith("+") && !HINT.test(hint)) throw twoReadings("Take the hint out.");
}

interface Bracket {
  /** Whether it holds the arguments of a call. */
  readonly isCall: boolean;
  /** The options rule of the function it belongs to. */
  readonly rule: OptionsRule | undefined;
  /** The argument that is read. */
  argument: number;
}

class Check {
  private readonly brackets: Bracket[] = [];
  /** The depths at which the names of a WITH go on behind a comma. */
  private readonly lists: number[] = [];
  /** The brackets a FROM of their own stands in, which is a query's where the bracket is no call's. */
  private readonly withFrom = new Set<number>();
  private first = 0;
  /** Where the last call's name stands. */
  private called = -1;

  constructor(private readonly tokens: Tokens) {}

  run(): void {
    this.readStart();
    this.readBrackets();
    for (let index = this.first; index < this.tokens.length; index += 1) this.readToken(index);
  }

  private readStart(): void {
    const { tokens } = this;
    if (tokens.sign(tokens.length - 1, ";")) tokens.pop();
    let at = 0;
    if (tokens.word(0) === "EXPLAIN") {
      at = 1;
      while (EXPLAIN_WORDS.has(tokens.word(at))) at += 1;
    }
    while (tokens.sign(at, "(")) {
      this.brackets.push({ isCall: false, rule: undefined, argument: 0 });
      at += 1;
    }
    if (!FIRST.has(tokens.word(at))) throw new Refusal(NOT_A_READ);
    this.first = at;
  }

  /** Finds each bracket's end and what it holds. */
  private readBrackets(): void {
    const { tokens } = this;
    const open: number[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens.sign(index, ";")) throw new Refusal(SEVERAL);
      if (tokens.sign(index, "(")) open.push(index);
      else if (tokens.sign(index, ")")) {
        if (open.pop() === undefined) throw new Refusal(NOT_A_READ);
      } else if (tokens.word(index) === "FROM" && tokens.word(index - 1) !== "DISTINCT") {
        const holder = open.at(-1);
        if (holder !== undefined) this.withFrom.add(holder);
      }
    }
    if (open.length > 0) throw new Refusal(NOT_A_READ);
  }

  private readToken(index: number): void {
    const { tokens, brackets, lists } = this;
    if (tokens.is(index, SIGN)) return this.readSign(index);
    if (tokens.is(index, TEXT)) {
      if (tokens.word(index - 1) === "USING") throw new Refusal(PROGRAM);
      if (tokens.word(this.first).startsWith("DESC")) throw new Refusal(A_PATH);
      return;
    }
    const word = tokens.word(index);
    if (NEVER.has(word) && !(word === "CREATE" && index === this.first + 1 && tokens.word(this.first) === "SHOW")) {
      const why = `The statement holds ${word} outside of quotes, ${ENDING} A name is written in backticks.`;
      throw new Refusal(word === "DROP" && this.isBehindPipe(index) ? `${why} ${PIPE_DROP}` : why);
    }
    if (!tokens.sign(index + 1, "(")) {
      if (word === "WITH" && this.startsList(index)) lists.push(brackets.length);
      return;
    }
    if (word === "IDENTIFIER") throw new Refusal(COMPUTED);
    // Its conditions stand behind AS, where everywhere else a name the statement gives stands.
    if (word === "MATCH_RECOGNIZE") throw new Refusal(ROW_PATTERN);
    // Options stand behind the bracket a time travel ends in as well, where a name is an alias.
    if (word === "WITH") throw new Refusal(TABLE_OPTIONS);
    if (this.isNamed(index) || this.isKeyword(index, word)) return;
    this.readCall(index);
  }

  private readSign(index: number): void {
    const { tokens, brackets, lists } = this;
    const bracket = brackets.at(-1);
    // No text takes a bracket, and one in double quotes is a name to a reader set that way.
    if (tokens.sign(index, "(") && tokens.is(index - 1, TEXT)) throw new Refusal(QUOTED_CALL);
    if (tokens.sign(index, "("))
      brackets.push({ isCall: this.called === index - 1, rule: this.ruleOf(index - 1), argument: 0 });
    else if (tokens.sign(index, ")")) {
      brackets.pop();
      const goesOn = tokens.sign(index + 1, ",") || ["AS", "MAX"].includes(tokens.word(index + 1));
      const open = goesOn ? brackets.length : brackets.length - 1;
      while (lists.length > 0 && lists.at(-1)! > open) lists.pop();
    } else if (bracket?.rule !== undefined) {
      if (tokens.sign(index, "=") && tokens.sign(index + 1, ">")) throw new Refusal(OPTIONS);
      if (!tokens.sign(index, ",")) return;
      bracket.argument += 1;
      if (bracket.argument >= bracket.rule.at) this.readOptions(index + 1, bracket.rule);
    }
  }

  /** The options rule of the function whose name stands at `index`; a keyword there has none. */
  private ruleOf(index: number): OptionsRule | undefined {
    const { tokens } = this;
    if (index < 0 || !(tokens.is(index, WORD) || tokens.is(index, NAME))) return undefined;
    return OPTIONS_RULES.get((tokens.texts[index] as string).toLowerCase());
  }

  /** Reads the argument that begins at `index` as `map('name', 'value', ...)`, or refuses it. */
  private readOptions(index: number, { keys }: OptionsRule): void {
    const { tokens } = this;
    if (tokens.word(index) !== "MAP" || !tokens.sign(index + 1, "(")) throw new Refusal(OPTIONS);
    let at = index + 2;
    for (;;) {
      const [key, value] = [tokens.texts[at] ?? "", tokens.texts[at + 2] ?? ""];
      const isPair = tokens.is(at, TEXT) && tokens.sign(at + 1, ",") && tokens.is(at + 2, TEXT);
      if (!isPair || !PLAIN_TEXT.test(key) || !PLAIN_TEXT.test(value)) throw new Refusal(OPTIONS);
      if (!keys.has(key.slice(1, -1).toLowerCase())) throw new Refusal(OPTIONS);
      at += 3;
      if (tokens.sign(at, ")")) break;
      if (!tokens.sign(at, ",")) throw new Refusal(OPTIONS);
      at += 1;
    }
    if (!tokens.sign(at + 1, ",") && !tokens.sign(at + 1, ")")) throw new Refusal(OPTIONS);
  }

  /** Whether the name at `index` is one the statement gives: an alias with its columns, or an entry of a WITH. */
  private isNamed(index: number): boolean {
    const { tokens, lists, brackets } = this;
    if (tokens.word(index - 1) === "AS" && tokens.word(index) !== "OF") return true;
    // Behind a bracket's end no call can stand, so a name there is the alias of what ended.
    if (tokens.sign(index - 1, ")")) return true;
    if (lists.at(-1) !== brackets.length) return false;
    const before = tokens.word(index - 1);
    if (before === "WITH") return true;
    if (before === "RECURSIVE") return tokens.word(index - 2) === "WITH";
    return tokens.sign(index - 1, ",") && tokens.sign(index - 2, ")");
  }

  /** Whether the WITH at `index` begins a query and is not the name of a column: a name and what it stands for follow. */
  private startsList(index: number): boolean {
    const { tokens } = this;
    if (index === this.first) return true;
    if (!tokens.sign(index - 1, "(")) return false;
    const name = tokens.word(index + 1) === "RECURSIVE" && !tokens.sign(index + 2, "(") ? index + 2 : index + 1;
    if (tokens.word(name) === "AS" || !(tokens.is(name, WORD) || tokens.is(name, NAME))) return false;
    return tokens.sign(name + 1, "(") || (tokens.word(name + 1) === "AS" && tokens.sign(name + 2, "("));
  }

  private isBehindPipe(index: number): boolean {
    return this.tokens.sign(index - 1, ">") && this.tokens.sign(index - 2, "|");
  }

  /** Whether an expression or a table has ended at `index`, so that no call can stand behind it. */
  private isOperandEnd(index: number): boolean {
    const { tokens } = this;
    if (index < this.first) return false;
    if (!tokens.is(index, SIGN)) {
      const word = tokens.word(index);
      // What a NOT negates may be an operator, as IN is, which stands behind an operand all the same.
      if (word === "NOT") return tokens.word(index - 1) !== "NOT" && this.isOperandEnd(index - 1);
      if (word === "ZONE") return tokens.word(index - 1) !== "TIME";
      return !BEFORE_OPERAND.has(word);
    }
    const sign = tokens.texts[index] as string;
    if (sign !== "*") return ")]}?".includes(sign);
    // A star that is no product stands for all columns.
    const isAll = [",", ".", "("].some((each) => tokens.sign(index - 1, each));
    return isAll || ["SELECT", "DISTINCT", "ALL"].includes(tokens.word(index - 1));
  }

  private isBehindSetOperator(index: number): boolean {
    const before = this.tokens.word(index - 1);
    const at = before === "ALL" || before === "DISTINCT" ? index - 2 : index - 1;
    return SET_OPERATORS.has(this.tokens.word(at));
  }

  /** Whether the word at `index`, which has a bracket behind it, is one of the language there and calls nothing. */
  private isKeyword(index: number, word: string): boolean {
    const { tokens } = this;
    if (word === "") return false;
    if (this.isOperandEnd(index - 1) && BEHIND_OPERAND.has(word)) return true;
    if (this.isBehindPipe(index) && BEHIND_PIPE.has(word)) return true;
    const before = tokens.word(index - 1);
    if (QUERY_WORDS.has(word)) {
      if (index === this.first || this.isBehindSetOperator(index)) return true;
      if ((word === "TABLE" || word === "VALUES") && (before === "FROM" || before === "JOIN")) return true;
      if (word === "TABLE") return false;
      if (word === "FROM") return before === "DISTINCT" && ["IS", "NOT"].includes(tokens.word(index - 2));
      return tokens.sign(index - 1, "(") && this.holdsQuery(index - 1);
    }
    switch (word) {
      case "NOT":
        return true;
      case "ALL":
      case "DISTINCT":
        return (
          before === "SELECT" ||
          before === "LIKE" ||
          before === "ILIKE" ||
          SET_OPERATORS.has(before) ||
          (word === "DISTINCT" && tokens.sign(index - 1, "(") && this.brackets.at(-1)?.isCall === true)
        );
      case "WHEN":
        return before === "CASE";
      case "OF":
        return before === "AS";
      case "LATERAL":
        return (tokens.sign(index - 1, ",") || before === "JOIN") && LATERAL_QUERY.has(tokens.word(index + 2));
      case "ROLLUP":
        return before === "BY" && tokens.word(index - 2) === "GROUP";
      default:
        return TYPES.has(word) && tokens.sign(index - 1, ":");
    }
  }

  /** Whether the bracket at `index` can hold only a query, and no expression that begins with a call. */
  private holdsQuery(index: number): boolean {
    const { tokens } = this;
    const before = tokens.word(index - 1);
    if (["AS", "FROM", "JOIN", "LATERAL"].includes(before)) return true;
    return this.brackets.at(-1)?.isCall === false && this.withFrom.has(index);
  }

  private readCall(index: number): void {
    const { tokens } = this;
    this.called = index;
    const [text, isPart] = [tokens.texts[index] as string, tokens.sign(index - 1, ".")];
    const name = text.toLowerCase();
    if (READ_FUNCTIONS.has(name) && (!isPart || this.isBuiltin(index))) return;
    const why = isPart ? undefined : REFUSED_FUNCTIONS.get(name);
    const shown = SHOWN_NAME.test(name) ? name : "a function";
    const said =
      why === undefined
        ? `The statement calls ${shown}, which is not one of the functions this package knows to be a read,`
        : `The statement calls ${shown}, which ${why},`;
    const alias = !isPart && this.isOperandEnd(index - 1) ? " Write AS before an alias." : "";
    throw new Refusal(`${said} ${ENDING}${alias}`);
  }

  /** Whether the name at `index` is written in full as one of Databricks' own functions: `system.builtin.<name>`. */
  private isBuiltin(index: number): boolean {
    const { tokens } = this;
    return (
      tokens.texts[index - 2]?.toUpperCase() === "BUILTIN" &&
      tokens.sign(index - 3, ".") &&
      tokens.texts[index - 4]?.toUpperCase() === "SYSTEM" &&
      !tokens.sign(index - 5, ".")
    );
  }
}

/** Why `statement` is not sent on a read-only connection, or undefined where it is a read. */
export function refuseWrite(statement: string): string | undefined {
  try {
    new Check(new Tokens(statement)).run();
    return undefined;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}
