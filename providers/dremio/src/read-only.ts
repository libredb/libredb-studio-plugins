/**
 * The read-only check. Dremio's API has no read-only session, so on a read-only connection the package reads the
 * statement itself and sends only what it can tell is a read.
 *
 * It is closed: a statement begins with one of the forms below, holds none of the words no read needs, and calls only
 * functions of a list (read-functions.ts), or it is refused. Dremio takes no write inside of a query, so the first
 * words and the calls carry the check. A name is a call wherever a bracket stands behind it, whatever stands between
 * them; a word of the language in front of a bracket calls nothing, but in quotes it is a name, and a user can have made
 * a function of that name. What two readers could read differently is refused as well. What a view does is not in the
 * text (docs/dremio.md).
 */
import { functionsOf, REFUSED_FUNCTIONS, SYS_FUNCTIONS } from "./read-functions";
import { NAME, NUMBER, OPEN, piecesOf, type Room, SIGN, TEXT, WORD } from "./reading";

const ENDING = "and this connection is read-only. Nothing was sent.";
export const NOT_A_READ = `This statement is not one this package can tell is a read, ${ENDING}`;
export const SEVERAL = `The text holds more than one statement, ${ENDING}`;
export const TWO_READINGS =
  "Dremio and Studio could read this text differently, so it is not run on a read-only connection. Nothing was sent.";
/** The most brackets open at once: many times what a statement somebody wrote has. */
const MAX_BRACKETS = 10_000;
const TOO_DEEP = `The statement has more than ${MAX_BRACKETS.toLocaleString("en-US")} brackets in each other, ${ENDING}`;

const wordsOf = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

const QUERIES = wordsOf("SELECT WITH VALUES");
/** The words no read needs; a column of such a name stands in double quotes. */
const NEVER = wordsOf("INSERT UPDATE DELETE MERGE INTO CREATE ALTER DROP TRUNCATE CALL GRANT REVOKE");
/** What SHOW may show, by its next words. It also lists the files of a source, which is not among them. */
const SHOWN = wordsOf("SCHEMAS DATABASES TABLES VIEWS FUNCTIONS BRANCHES TAGS LOG LOGS TBLPROPERTIES");
/** What stands between EXPLAIN PLAN and FOR. */
const PLAN_FORMS: ReadonlySet<string> = new Set([
  "",
  "INCLUDING ALL ATTRIBUTES",
  "EXCLUDING ATTRIBUTES",
  "WITH IMPLEMENTATION",
  "WITHOUT IMPLEMENTATION",
]);
/** The words of the language a bracket stands behind, and the types that take a length. None of them is a call. */
const TAKE_BRACKETS = wordsOf(`
  ALL AND ANY ARRAY AS BETWEEN BY CASE CUBE DISTINCT ELSE EXCEPT EXISTS FILTER FOR FROM GROUP HAVING IN INTERSECT JOIN
  LATERAL LIKE LIMIT MAP MINUS NOT OFFSET ON OR OVER PIVOT QUALIFY ROLLUP ROW SELECT SOME TABLE THEN UNION UNNEST UNPIVOT
  USING VALUES WHEN WHERE
  CHAR CHARACTER VARCHAR DECIMAL DEC NUMERIC BINARY VARBINARY TIME TIMESTAMP
`);

/** What ends the reading with a sentence for the user. */
class Refusal extends Error {}

/** Refuses what stands between two pieces where another reader could take it for code, or the code for it. */
function checkRoom(text: string, kind: Room, start: number, end: number): void {
  // Other readers know no comment of two slashes, end one at the slash behind three stars, or count one inside another.
  const isOdd =
    kind === "slashes" ||
    (kind === "block" && (text.startsWith("/***/", start) || text.slice(start + 2, end - 2).includes("/*")));
  if (isOdd) throw new Refusal(TWO_READINGS);
}

class Check {
  private readonly kinds: readonly number[];
  private readonly starts: readonly number[];
  private readonly ends: readonly number[];
  /** The end of each bracket that opens at a piece. */
  private readonly closing = new Map<number, number>();

  constructor(
    private readonly text: string,
    private readonly functions: ReadonlySet<string>,
  ) {
    ({
      kinds: this.kinds,
      starts: this.starts,
      ends: this.ends,
    } = piecesOf(text, (kind, start, end) => checkRoom(text, kind, start, end)));
  }

  run(): void {
    this.readPieces();
    this.readStart();
    for (let index = 0; index < this.kinds.length; index += 1) this.readWord(index);
  }

  private is(index: number, kind: number): boolean {
    return this.kinds[index] === kind;
  }

  private sign(index: number, sign: string): boolean {
    return this.is(index, SIGN) && this.text[this.starts[index] as number] === sign;
  }

  private piece(index: number): string {
    return this.text.slice(this.starts[index], this.ends[index]);
  }

  /** The bare word at `index` in upper case, or an empty text where none stands there or a dot stands before it. */
  private word(index: number): string {
    return this.is(index, WORD) && !this.sign(index - 1, ".") ? this.piece(index).toUpperCase() : "";
  }

  /** Refuses what is read in two ways, and finds each bracket's end. */
  private readPieces(): void {
    const open: number[] = [];
    let { length } = this.kinds;
    while (length > 0 && this.sign(length - 1, ";")) length -= 1;
    for (let index = 0; index < length; index += 1) {
      if (this.is(index, OPEN)) throw new Refusal(TWO_READINGS);
      if (this.is(index, WORD) && !/^[\w$\p{L}\p{M}\p{N}]+$/u.test(this.piece(index))) throw new Refusal(TWO_READINGS);
      if (this.is(index, WORD) && this.piece(index).includes("$$")) throw new Refusal(TWO_READINGS);
      if (!this.is(index, SIGN)) continue;
      const sign = this.piece(index);
      // `U&` before a quote lets the text or the name in it hold escapes, so `&` is not among these, and neither is the
      // one sign that ends a comment, where none is open.
      if (!/^[!%()*+,./:;<=>?[\]|-]$/.test(sign)) throw new Refusal(TWO_READINGS);
      const isTouching = this.sign(index + 1, "*") && this.ends[index] === this.starts[index + 1];
      // What opens a hint is code to Dremio and a comment to others.
      if (sign === "/" && isTouching) throw new Refusal(TWO_READINGS);
      if (sign === ";") throw new Refusal(SEVERAL);
      if (sign === "(") {
        open.push(index);
        if (open.length > MAX_BRACKETS) throw new Refusal(TOO_DEEP);
      } else if (sign === ")") {
        const from = open.pop();
        if (from === undefined) throw new Refusal(NOT_A_READ);
        this.closing.set(from, index);
      }
    }
    if (open.length > 0) throw new Refusal(NOT_A_READ);
  }

  /** Refuses a statement that begins with none of the forms of a read. */
  private readStart(): void {
    let at = 0;
    while (this.sign(at, "(")) at += 1;
    if (QUERIES.has(this.word(at))) return;
    if (at > 0) throw new Refusal(NOT_A_READ);
    const [first, second, third] = [this.word(0), this.word(1), this.word(2)];
    if (first === "EXPLAIN" && second === "PLAN") return this.readPlan();
    if (first === "SHOW" && (SHOWN.has(second) || (second === "CREATE" && (third === "TABLE" || third === "VIEW")))) {
      return;
    }
    if (first !== "DESCRIBE" && first !== "DESC") throw new Refusal(NOT_A_READ);
  }

  private readPlan(): void {
    const form: string[] = [];
    let at = 2;
    for (; this.word(at) !== "FOR"; at += 1) {
      if (form.length === 5 || this.word(at) === "") throw new Refusal(NOT_A_READ);
      form.push(this.word(at));
    }
    const words = form.join(" ").replace(/ ?\bAS (?:XML|JSON)$/, "");
    at += 1;
    while (this.sign(at, "(")) at += 1;
    if (!PLAN_FORMS.has(words) || !QUERIES.has(this.word(at))) throw new Refusal(NOT_A_READ);
  }

  private readWord(index: number): void {
    if (!this.is(index, WORD) && !this.is(index, NAME)) {
      // A text takes no bracket, and a number none: another reader would find a name there.
      if ((this.is(index, TEXT) || this.is(index, NUMBER)) && this.sign(index + 1, "("))
        throw new Refusal(TWO_READINGS);
      return;
    }
    const word = this.word(index);
    // Some letters outside of ASCII are one of A to Z once the server takes a word in upper case.
    if (NEVER.has(word) || NEVER.has(word.toLowerCase().toUpperCase())) {
      const isShown = word === "CREATE" && index === 1 && this.word(0) === "SHOW";
      // TRUNCATE cuts a number as well, and then a bracket stands behind it.
      if (!isShown && !(word === "TRUNCATE" && this.sign(index + 1, "("))) {
        throw new Refusal(
          `The statement holds ${word} outside of quotes, ${ENDING} A name is written in double quotes.`,
        );
      }
    }
    if (this.sign(index + 1, "(")) this.readCall(index, word);
  }

  private readCall(index: number, word: string): void {
    const piece = this.piece(index);
    const name = this.is(index, NAME) ? piece.slice(1, -1).replaceAll('""', '"') : piece;
    if (/[^\x20-\x7e]/.test(name)) throw new Refusal(TWO_READINGS);
    if (word === "SETS" ? this.word(index - 1) === "GROUPING" : TAKE_BRACKETS.has(word)) return;
    if (this.isNamed(index)) return;
    const called = name.toUpperCase();
    const isPart = this.sign(index - 1, ".");
    if (isPart ? this.isOfSys(index, called) : this.functions.has(called)) return;
    const why = REFUSED_FUNCTIONS.get(called);
    if (why !== undefined) throw new Refusal(`The statement calls ${called}, which ${why}, ${ENDING}`);
    const shown = /^\w{1,64}$/.test(name) ? name : "a function";
    const isBehindName =
      this.is(index - 1, NAME) || (this.is(index - 1, WORD) && !TAKE_BRACKETS.has(this.word(index - 1)));
    const alias = isBehindName ? " Write AS before an alias." : "";
    throw new Refusal(
      `The statement calls ${shown}, which is not one of the functions this package knows to be a read, ${ENDING}${alias}`,
    );
  }

  /** Whether the name at `index` is one of the functions of `sys`, written with nothing before that. */
  private isOfSys(index: number, called: string): boolean {
    const schema = this.is(index - 2, NAME) ? this.piece(index - 2).slice(1, -1) : this.word(index - 2);
    return SYS_FUNCTIONS.has(called) && schema.toUpperCase() === "SYS" && !this.sign(index - 3, ".");
  }

  /** Whether the name at `index` is one the statement gives: an alias with its columns, or an entry of a WITH. */
  private isNamed(index: number): boolean {
    // Behind a bracket's end no call can stand, and behind AS only what is given a name with it.
    if (this.sign(index - 1, ")") || this.word(index - 1) === "AS") return true;
    if (this.word(index - 1) !== "WITH" && !this.sign(index - 1, ",")) return false;
    const end = this.closing.get(index + 1) as number;
    if (this.word(end + 1) !== "AS" || !this.sign(end + 2, "(")) return false;
    let query = end + 3;
    while (this.sign(query, "(")) query += 1;
    if (!QUERIES.has(this.word(query))) return false;
    for (let at = index + 2; this.is(at, WORD) || this.is(at, NAME); at += 2) {
      if (at + 1 === end) return true;
      if (!this.sign(at + 1, ",")) return false;
    }
    return false;
  }
}

/** Why `statement` is not sent on a read-only connection to a server of `version`, or undefined where it is a read. */
export function refuseWrite(statement: string, version?: string): string | undefined {
  try {
    new Check(statement, functionsOf(version)).run();
    return undefined;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}
