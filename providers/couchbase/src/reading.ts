/**
 * What the text of a statement says of its end: whether it only reads, so that the server may stop it once nobody wants
 * more of its rows (`http-transport.ts`).
 */
import { readSqlSpan, readSqlWord } from "@libredb/provider-sdk/sql";
import { COUCHBASE_SQL_GRAMMAR } from "./agent-boundary";

/** The first words of a query, and of the two statements that describe one and run nothing. */
const READING_WORDS: ReadonlySet<string> = new Set(["SELECT", "WITH", "FROM", "EXPLAIN", "INFER"]);

const NAMESPACE = /^`?(?:default|system)`?$/i;

/** Whether `name` is a namespace's, bare or in backticks. One with an escape is taken for it, whatever it spells. */
const isNamespaceName = (name: string): boolean =>
  NAMESPACE.test(name) || (name.startsWith("`") && name.includes("\\"));

const TRIVIA: ReadonlySet<string> = new Set(["whitespace", "line-comment", "block-comment"]);

/**
 * Whether `statement` only reads: its first word is one of a query, comments and opening parentheses aside, and it calls
 * no function of a user's.
 *
 * The rule is positive, since a statement that only reads is stopped where it stands: any other is read to its end.
 * Measured on Couchbase Server 8.0.2: after a WITH list and after a FROM clause the parser takes no INSERT, UPSERT,
 * UPDATE, DELETE, MERGE or EXECUTE FUNCTION, a subquery holds none of them, and one text holds one statement.
 *
 * A JavaScript function of the Enterprise Edition may write, also where a SELECT calls it. Under the query context every
 * statement is sent with, which names the bucket and no scope, the server finds such a function only by a name with its
 * scope or its namespace before it (`inventory.f(1)`, `default:f(1)`), so a call of a name with a dot or a namespace's
 * colon before it is taken for one. Any other colon is no path: the server takes one only after `default` or `system`,
 * and in an object (`{"n": COUNT(*)}`) or a slice (`[0:ABS(n)]`) it stands between two expressions.
 */
export function onlyReads(statement: string): boolean {
  let first: string | undefined;
  /** What the code before `at` ends with: a dot or colon, a name after one, or anything else. */
  let before: "path" | "path-name" | "other" = "other";
  let isNamespace = false;
  for (let at = 0; at < statement.length;) {
    // A bracket is code, and so is what it holds. Read as a span it would be read again for each one inside it.
    const span = statement[at] === "[" ? null : readSqlSpan(statement, at, COUCHBASE_SQL_GRAMMAR);
    if (span !== null && TRIVIA.has(span.kind)) {
      at = span.end;
      continue;
    }
    const word = span === null ? readSqlWord(statement, at) : null;
    if (first === undefined && (span !== null || statement[at] !== "(")) {
      first = word?.text ?? "";
      if (!READING_WORDS.has(first)) return false;
    }
    if (statement[at] === "(" && before === "path-name") return false;
    if (span !== null || word !== null) before = before === "path" ? "path-name" : "other";
    else before = statement[at] === "." || (statement[at] === ":" && isNamespace) ? "path" : "other";
    isNamespace = isNamespaceName(statement.slice(at, span?.end ?? word?.end ?? at));
    at = span?.end ?? word?.end ?? at + 1;
  }
  return first !== undefined;
}
