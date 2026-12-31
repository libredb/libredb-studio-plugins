/**
 * What a read-only connection sends: a statement this module knows to be a read. It is the first of two walls and is
 * written as if there were no second one: the read-only transaction a query runs in at the server holds a write, and
 * does not hold a call of a model, of a remote function or of a procedure, nor a change of the schema.
 *
 * Nothing passes because no rule names it. A text passes that begins as a read, holds no word of a write, no hint and
 * no call but those of closed lists, and no character whose reading is in doubt.
 */
import { isSyntax } from "./bracket-words";
import type { Dialect } from "./connection-options";
import { refusedBeforeSend } from "./errors";
import { BRACKET_WORDS, ENHANCED_FUNCTIONS, OTHER_FUNCTIONS, READ_FUNCTIONS, READ_HINTS } from "./read-functions";
import type { Statement } from "./statement-kind";
import { firstWord, isMark, isWord, type Token } from "./statement-reader";

const FIRST: Readonly<Record<Dialect, ReadonlySet<string>>> = Object.freeze({
  g: new Set(["SELECT", "WITH", "FROM", "GRAPH"]),
  p: new Set(["SELECT", "WITH", "TABLE"]),
});

const NEVER: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "INTO",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "CALL",
  "EXPORT",
  "GRANT",
  "REVOKE",
  "EXECUTE",
  "ANALYZE",
  "BATCH",
  "ENHANCE_QUERY",
]);

const HINT = /^\s*([A-Za-z_]+)\s*=\s*[A-Za-z0-9_]+\s*$/;
const PIPE_DROP = " Write |> SELECT with the columns to keep.";

const isPart = (token: Token | undefined): boolean => token?.kind === "word" || token?.kind === "name";

/** An open bracket: one behind a function with an `enhance_query` counts its arguments. */
interface Bracket {
  readonly at: number;
  readonly enhanced: boolean;
  argument: number;
}

class ReadCheck {
  private readonly tokens: readonly Token[];
  private readonly google: boolean;
  private readonly open: Bracket[] = [];
  /** Where the bracket opened that closes at a place. */
  private readonly opened = new Map<number, number>();

  constructor(private readonly statement: Statement) {
    this.tokens = statement.tokens;
    this.google = statement.dialect === "g";
  }

  /** The reason the statement is no read this check knows, or nothing. */
  reason(): string | undefined {
    const { fault, dialect } = this.statement;
    if (fault !== undefined) return `holds ${fault}`;
    if (this.statement.lane !== "query" || !FIRST[dialect].has(firstWord(this.tokens)))
      return "does not begin as a read";
    for (let at = 0; at < this.tokens.length; at += 1) {
      const reason = this.reasonAt(at, this.tokens[at] as Token);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  private reasonAt(at: number, token: Token): string | undefined {
    switch (token.kind) {
      case "hint":
        return hintReason(token.value);
      case "text":
        return this.textReason(at);
      case "number":
        return this.argumentReason(at);
      case "mark":
        return this.markReason(at, token.value);
      case "word":
      case "name":
        return this.nameReason(at, token);
    }
  }

  private textReason(at: number): string | undefined {
    const before = this.tokens[at - 1];
    // Whether a backslash escapes in the second as it did in the first depends on what stands between them.
    if (before?.escapes === true) return "holds a quoted text behind one that begins with E";
    return this.argumentReason(at);
  }

  private markReason(at: number, mark: string): string | undefined {
    const before = this.tokens[at - 1];
    if (mark === "(" || mark === "[" || mark === "{") {
      if (mark === "{" && (!this.google || isMark(before, "@"))) return "holds a hint this check cannot read";
      const reason = this.argumentReason(at);
      if (reason !== undefined) return reason;
      const call = mark === "(" ? this.callAt(at) : undefined;
      if (call?.reason !== undefined) return call.reason;
      this.open.push({ at, enhanced: call?.enhanced === true, argument: 0 });
      return undefined;
    }
    if (mark === ")" || mark === "]" || mark === "}") {
      const closed = this.open.pop();
      if (closed !== undefined) this.opened.set(at, closed.at);
      return undefined;
    }
    if (mark === ",") {
      const inside = this.open.at(-1);
      if (inside !== undefined) inside.argument += 1;
      return undefined;
    }
    if (mark === "`" || (this.google && mark === "$") || mark === "\\")
      return "holds a character this check does not know";
    return this.argumentReason(at);
  }

  private nameReason(at: number, token: Token): string | undefined {
    const upper = token.value.toUpperCase();
    if (token.kind === "name" && upper === "ENHANCE_QUERY") return wordReason(upper);
    if (token.kind === "word" && NEVER.has(upper) && !this.isMember(at)) {
      const piped = upper === "DROP" && isMark(this.tokens[at - 1], ">");
      return `${wordReason(upper)}${piped ? `.${PIPE_DROP.slice(0, -1)}` : ""}`;
    }
    return this.argumentReason(at);
  }

  /** Whether the name at `at` stands behind a dot that itself stands behind a name. */
  private isMember(at: number): boolean {
    return isMark(this.tokens[at - 1], ".") && isPart(this.tokens[at - 2]);
  }

  /** The third argument of such a function and each behind it goes by its name, so none can be `enhance_query`. */
  private argumentReason(at: number): string | undefined {
    const inside = this.open.at(-1);
    if (inside === undefined || !inside.enhanced || inside.argument < 2 || !isMark(this.tokens[at - 1], ",")) {
      return undefined;
    }
    const [first, second, third] = this.tokens.slice(at, at + 3);
    const named =
      isPart(first) && ((isMark(second, "=") && isMark(third, ">")) || (isMark(second, ":") && isMark(third, "=")));
    return named ? undefined : "gives a search function a third argument without its name";
  }

  /** What the bracket at `at` calls, where a name stands before it. */
  private callAt(at: number): { readonly reason?: string; readonly enhanced?: boolean } | undefined {
    const { tokens, google } = this;
    let last = at - 1;
    while (tokens[last]?.kind === "hint") last -= 1;
    const called = tokens[last];
    if (called === undefined || !isPart(called)) return undefined;
    let first = last;
    while (isMark(tokens[first - 1], ".") && isPart(tokens[first - 2])) first -= 2;
    if (isMark(tokens[first - 1], ".")) return { reason: "calls a function of a value" };
    const parts = tokens.slice(first, last + 1).filter(isPart);
    if (!google && parts.some(({ kind, value }) => kind === "name" && value.includes("."))) {
      return { reason: "calls a name with a dot in its quotes" };
    }
    if (parts.length === 1 && called.kind === "word") {
      const word = called.value.toUpperCase();
      if (BRACKET_WORDS[this.statement.dialect].has(word)) return undefined;
      if (isSyntax(this.statement.dialect, { tokens, at: first, opens: at, opened: this.opened })) return undefined;
      if (isWord(tokens[first - 1], "TABLESAMPLE") && (word === "BERNOULLI" || word === "RESERVOIR")) return undefined;
    }
    if (!google && parts.length === 1 && this.namesColumns(first, at)) return undefined;
    const name = google
      ? parts
          .map(({ value }) => value.toUpperCase())
          .join(".")
          .replace(/^SAFE\./, "")
      : parts
          .map(({ kind, value }) => (kind === "word" ? value.toLowerCase() : value))
          .join(".")
          .replace(/^pg_catalog\./, "");
    if (!google && name === "spanner.reservoir" && isWord(tokens[first - 1], "TABLESAMPLE")) return undefined;
    const other = OTHER_FUNCTIONS[this.statement.dialect].get(name);
    if (other !== undefined) return { reason: `calls ${name}, which ${other}` };
    if (READ_FUNCTIONS[this.statement.dialect].has(name)) return { enhanced: ENHANCED_FUNCTIONS.has(name) };
    const shown = name.length > 100 ? `${name.slice(0, 100)}...` : name;
    return { reason: `calls ${shown}, which is not one of the functions this package knows to be a read` };
  }

  /**
   * Whether the name at `at` is no function but PostgreSQL's alias of a table or an entry of `WITH`, with its columns in
   * the bracket at `opens`: plain names and commas alone, and before or behind it the words that make it one.
   */
  private namesColumns(at: number, opens: number): boolean {
    const { tokens } = this;
    const before = tokens[at - 1];
    const alias = isWord(before, "AS");
    if (!alias && !isMark(before, ",") && !isWord(before, "WITH") && !isWord(before, "RECURSIVE")) return false;
    let closes = opens + 1;
    while (isPart(tokens[closes]) || isMark(tokens[closes], ",")) closes += 1;
    if (!isMark(tokens[closes], ")") || closes === opens + 1) return false;
    if (alias) return true;
    if (!isWord(tokens[closes + 1], "AS")) return false;
    let body = closes + 2;
    if (isWord(tokens[body], "NOT")) body += 1;
    if (isWord(tokens[body], "MATERIALIZED")) body += 1;
    // A bracket of columns with their types can follow a function too, and never begins as a query does.
    return (
      isMark(tokens[body], "(") &&
      ["SELECT", "WITH", "TABLE", "VALUES", "("].some((begins) =>
        begins === "(" ? isMark(tokens[body + 1], begins) : isWord(tokens[body + 1], begins),
      )
    );
  }
}

const wordReason = (word: string): string => `holds the word ${word}`;

function hintReason(inside: string): string | undefined {
  for (const part of inside.split(",")) {
    const key = HINT.exec(part)?.[1]?.toUpperCase();
    if (key === undefined) return "holds a hint this check cannot read";
    if (!READ_HINTS.has(key))
      return `holds the hint ${key.slice(0, 100)}, which is not one of those this package knows`;
  }
  return undefined;
}

/** Why `statement` is not known to be a read, or nothing where it is one. */
export function writeReason(statement: Statement): string | undefined {
  return new ReadCheck(statement).reason();
}

/** Refuses on a read-only connection every statement that is not known to be a read. */
export function refuseWrite(statement: Statement): void {
  const reason = writeReason(statement);
  if (reason !== undefined) {
    throw refusedBeforeSend(`This connection is read-only, and the statement ${reason}. Nothing was sent.`);
  }
}
