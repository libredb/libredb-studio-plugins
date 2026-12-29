/**
 * The read-only gate. Athena has no session it holds to reading, so on a read-only connection the package reads the
 * statement itself and sends only what it can tell is a read.
 *
 * It is closed: a statement begins with one of the words below, holds none of the words no read needs, and calls no
 * table function, or it is refused. AWS sends queries to a reader based on Trino's grammar and DDL to one based on
 * Hive's and does not say how it tells them apart, so a text the two would cut into words at different places is
 * refused as well, and a text with a backslash is read both ways. What a view does is not in the text (docs/athena.md).
 */
import { readSqlWord, type SqlSpanGrammar } from "@libredb/provider-sdk/sql";
import { ESCAPED_READING, hasTwoReadings, isOpenQuote, isTrivia, READING, spanAt } from "./reading";

export const NOT_A_READ =
  "This statement is not one Studio can tell is a read, and this connection is read-only. Nothing was sent.";
export const TABLE_FUNCTION =
  "This statement calls a table function, which can write in another system, and this connection is read-only. Nothing was sent.";
export const TWO_READINGS =
  "This statement holds a character sequence that two SQL readers take apart differently, and this connection is read-only. Remove the comment, or write the backslash as chr(92). Nothing was sent.";

const QUERIES: ReadonlySet<string> = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);
const LISTINGS: ReadonlySet<string> = new Set(["SHOW", "DESCRIBE", "DESC"]);
/** Reserved in Athena's queries (AWS's list), so none stands unquoted in a query that reads. */
const NEVER_IN_A_READ: ReadonlySet<string> = new Set([
  "ALTER",
  "CREATE",
  "DEALLOCATE",
  "DELETE",
  "DROP",
  "EXECUTE",
  "INSERT",
  "INTO",
  "PREPARE",
]);
const EXPLAIN_OPTIONS: ReadonlySet<string> = new Set(["TYPE", "FORMAT"]);

interface Token {
  readonly kind: "word" | "sign" | "quoted";
  /** A word in upper case, a sign as it is, and the quote a string or a name opens with. */
  readonly text: string;
  readonly at: number;
  readonly end: number;
}

/** What the reader stops with where two readers of SQL would go on from different places. */
class Ambiguous extends Error {}

/** Whether a comment ends elsewhere for a reader that nests comments, or that ends a line at a line feed alone. */
function endsElsewhere(text: string, at: number, end: number): boolean {
  if (text[at] === "/") return text.slice(at + 2, end).includes("/*");
  const back = text.slice(at, end + 1).indexOf("\r");
  return back !== -1 && text[at + back + 1] !== "\n";
}

/** The statement's words, signs and quoted runs; a `;` in a quote or a comment is told through `heldEnd`. */
function* tokensOf(text: string, reading: SqlSpanGrammar, heldEnd: () => void): Generator<Token, undefined> {
  let previous: Token | undefined;
  for (let at = 0; at < text.length;) {
    const span = spanAt(text, at, reading);
    if (span !== null) {
      const { end, kind, terminated } = span;
      // `ESCAPE '\'` is whole for the first reading and open for the second, which has no statement to run then.
      if (reading === ESCAPED_READING && isOpenQuote(text, at, span)) {
        yield { kind: "quoted", text: text[at] as string, at, end };
        return undefined;
      }
      if (!terminated || kind === "dollar-string") throw new Ambiguous();
      if (kind !== "whitespace" && text.slice(at, end).includes(";")) heldEnd();
      if ((kind === "line-comment" || kind === "block-comment") && endsElsewhere(text, at, end)) throw new Ambiguous();
      if (!isTrivia(span)) {
        // `E'...'` is a string with escapes for one reader and a word before a string for another.
        if (text[at] === "'" && previous?.text === "E" && previous.end === at) throw new Ambiguous();
        previous = { kind: "quoted", text: text[at] as string, at, end };
        yield previous;
      }
      at = end;
      continue;
    }
    const word = readSqlWord(text, at);
    const token: Token =
      word === null
        ? { kind: "sign", text: text[at] as string, at, end: at + 1 }
        : { kind: "word", text: word.text, at, end: word.end };
    if (token.text.includes("$") || token.text === "\\" || token.text === "`") throw new Ambiguous();
    previous = token;
    yield token;
    at = token.end;
  }
  return undefined;
}

/** The first token of the statement EXPLAIN is asked about: behind its words and its options, which write nothing. */
function explained(next: () => Token | undefined): Token | undefined {
  let token = next();
  if (token?.text === "ANALYZE") token = next();
  if (token?.text === "VERBOSE") token = next();
  if (token?.text !== "(") return token;
  token = next();
  if (token?.kind !== "word" || !EXPLAIN_OPTIONS.has(token.text)) return token;
  // From an option to the bracket behind the last one: words and commas alone.
  while (token !== undefined && (token.kind === "word" || token.text === ",")) token = next();
  return token?.text === ")" ? next() : undefined;
}

function refusal(text: string, reading: SqlSpanGrammar): string | undefined {
  let holdsEnd = false;
  const tokens = tokensOf(text, reading, () => {
    holdsEnd = true;
  });
  const next = (): Token | undefined => tokens.next().value;

  let token = next();
  if (token?.text === "EXPLAIN") token = explained(next);
  while (token?.text === "(") token = next();
  if (token?.kind !== "word") return NOT_A_READ;
  const first = token.text;
  const lists = LISTINGS.has(first);
  if (!lists && !QUERIES.has(first)) return NOT_A_READ;

  let previous = token;
  for (token = next(); token !== undefined; previous = token, token = next()) {
    const { kind, text: said } = token;
    // Only room may stand behind the `;` that ends the statement.
    if (previous.text === ";") return NOT_A_READ;
    if (said === "(" && previous.text === "TABLE") return TABLE_FUNCTION;
    if (kind === "quoted" && said === "`" && !lists) return TWO_READINGS;
    if (kind !== "word" || !NEVER_IN_A_READ.has(said)) continue;
    const showsCreate = said === "CREATE" && first === "SHOW" && previous.text === "SHOW";
    if (!showsCreate) return NOT_A_READ;
  }
  // SHOW and DESCRIBE go to the other reader, and where that one ends a statement is not known.
  return lists && holdsEnd ? TWO_READINGS : undefined;
}

function refusalIn(statement: string, reading: SqlSpanGrammar): string | undefined {
  try {
    return refusal(statement, reading);
  } catch (error) {
    if (error instanceof Ambiguous) return TWO_READINGS;
    throw error;
  }
}

/** Why `statement` is not sent on a read-only connection, or undefined where it is a read in both readings. */
export function refuseWrite(statement: string): string | undefined {
  const refused = refusalIn(statement, READING);
  if (refused !== undefined || !hasTwoReadings(statement)) return refused;
  return refusalIn(statement, ESCAPED_READING) === undefined ? undefined : TWO_READINGS;
}
