/**
 * The gate every statement passes, by its first word. The server takes one statement in a request, and none that
 * begins with one of the words of a read writes, so what stands behind the word is the server's to judge.
 *
 * The word is read as the server's lexer reads it. What that passes over in front of a statement is left out of what
 * is sent, so the server sees the word that was read here and nothing before it. A word with a letter outside of ASCII
 * goes nowhere: the server folds some of these to ASCII, and Studio, which asks before a write, does not.
 */
import { refusedBeforeSend } from "./errors";

/** A word of ASCII letters that ends there for the server too. */
const WORD = /[A-Za-z]+(?![A-Za-z0-9_@$]|[^\x00-\x7f])/y;
/** What may stand in brackets behind EXPLAIN. */
const OPTIONS = /\([A-Za-z \r\n\t,]*\)/y;
const LINE_END = /[\r\n]/g;

const QUERIES: ReadonlySet<string> = new Set(["SELECT", "WITH", "VALUES"]);
/** What the server has a plan for. It answers for another statement with its own form of it. */
const PLANNED: ReadonlySet<string> = new Set([...QUERIES, "INSERT", "COPY"]);

const NO_WORD =
  "A statement begins with a word of the letters A to Z. This one begins with another sign, so it is not clear what it would do. Nothing was sent.";
const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";

/** How a text begins. */
export interface Front {
  /** Where its first word starts. */
  readonly start: number;
  /** That word in capitals, or "" where it is none. */
  readonly word: string;
  /** Whether the text is one that reads. */
  readonly isRead: boolean;
  /** The word behind EXPLAIN and its options, where the text begins with it. */
  readonly explained?: string;
}

/** The place behind the blanks and comments at `from`; a comment without its end reaches to the end of the text. */
function behindHidden(text: string, from: number): number {
  let at = from;
  for (;;) {
    const sign = text[at];
    if (sign === " " || sign === "\r" || sign === "\n" || sign === "\t") at += 1;
    else if (text.startsWith("--", at)) {
      LINE_END.lastIndex = at;
      at = LINE_END.exec(text)?.index ?? text.length;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      at = end === -1 ? text.length : end + 2;
    } else return at;
  }
}

/** The word at `at`, in capitals, or "". */
function wordAt(text: string, at: number): string {
  WORD.lastIndex = at;
  return (WORD.exec(text)?.[0] ?? "").toUpperCase();
}

export function frontOf(text: string): Front {
  const start = behindHidden(text, 0);
  const word = wordAt(text, start);
  if (word !== "EXPLAIN") return { start, word, isRead: QUERIES.has(word) || word === "SHOW" };
  let at = behindHidden(text, start + word.length);
  const option = wordAt(text, at);
  OPTIONS.lastIndex = at;
  const length = option === "ANALYZE" || option === "VERBOSE" ? option.length : (OPTIONS.exec(text)?.[0].length ?? 0);
  if (length > 0) at = behindHidden(text, at + length);
  const explained = wordAt(text, at);
  return { start, word, isRead: QUERIES.has(explained), explained };
}

export interface Asked {
  readonly readOnly: boolean;
  readonly text: string;
  /** Whether the plan of the text is asked for, and not its run. */
  readonly isPlan: boolean;
}

/** How the text begins, or a refusal of one that may not be sent. */
export function refuseWrite({ readOnly, text, isPlan }: Asked): Front {
  const front = frontOf(text);
  const { start, word, isRead, explained } = front;
  if (start === text.length) throw refusedBeforeSend(NO_STATEMENT);
  if (word === "") throw refusedBeforeSend(NO_WORD);
  if (readOnly && !isRead) {
    const named = explained ? `${word} ${explained}` : word;
    throw refusedBeforeSend(
      `${named.slice(0, 40)} is not a read, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.`,
    );
  }
  if (isPlan && !PLANNED.has(word)) {
    throw refusedBeforeSend(
      `CrateDB has no plan of ${word.slice(0, 40)}, only of a query, an INSERT or a COPY. Nothing was sent.`,
    );
  }
  return front;
}
