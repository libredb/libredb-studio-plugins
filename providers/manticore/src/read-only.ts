/**
 * The one gate every statement of the editor passes. Some are refused on every connection, since they would hold for
 * nothing or are not for a user. On a read-only connection the list below is the lock: a statement is sent where its
 * whole form stands there, and where it names no function, no library and no file that this package does not know.
 */
import { refusedBeforeSend } from "./errors";
import { FUNCTIONS, RANKER_FUNCTIONS, RANKERS } from "./functions";
import { shownSentence } from "./shown";
import { isSearched, lower, type Piece, readStatement, type Statement, wordAt } from "./text";

const SESSION =
  "Each statement has a session of its own here, so this would hold for nothing. For one search write OPTION behind it. Nothing was sent.";
const DEVELOPERS = "This is a command for the server's own developers. It is not sent.";
const RENAMED =
  "Manticore gives the table of an UPDATE no other name. Write UPDATE t SET ... with the bare names of its columns. Nothing was sent.";
const STAR =
  "Not every version of Manticore takes the name t for a table beside this quoted text. Write the table without another name, and * for t.*. Nothing was sent.";
/** The word `t` and a point behind a word, beside which not every version reads a quoted text alike. */
const OF_AN_ALIAS = /\st\b|[\w\u0080-\uffff]\./i;
const OF_A_SESSION = new Set("BEGIN START COMMIT ROLLBACK SAVEPOINT USE LOCK UNLOCK".split(" "));

const TURN_OFF = "turn off Read-only in its settings to run it. Nothing was sent.";
const VECTOR = `The server turns this text into a vector, for which it may send it to another service, so a read-only connection does not run it: give KNN a list of numbers, or ${TURN_OFF}`;
const FILES = `This names a setting that opens files of the server, so a read-only connection does not run it: ${TURN_OFF}`;
const LIBRARY = `This names a setting that loads a library of the server, so a read-only connection does not run it: ${TURN_OFF}`;
const HIDDEN = `A quoted value of this search holds a statement, a library or a search by a text, so a read-only connection does not run it: ${TURN_OFF}`;

const STATEMENT = /\b(?:select|show|set|token)\b/i;
const SETTING = /\b(?:token_filter|token_filter_options|ranker|knn|hybrid_match)\s*[`/=(]/i;

/** Whether a quoted value of a search holds a statement behind a `;`, a library, or a vector made of a text. */
function adds(value: string): boolean {
  const end = value.indexOf(";");
  return SETTING.test(value) || (end !== -1 && STATEMENT.test(value.slice(end)));
}

/** The forms beside SELECT and CALL: `n` is the name of a table, `t` a quoted text, `[like]` may be left out. */
const FORMS: readonly (readonly string[])[] = [
  "DESC n",
  "DESC n TABLE",
  "DESC n [like]",
  "DESCRIBE n",
  "DESCRIBE n TABLE",
  "DESCRIBE n [like]",
  "EXPLAIN QUERY n t",
  "EXPLAIN QUERY n t OPTION FORMAT = DOT",
  "SHOW TABLES [like]",
  "SHOW DATABASES [like]",
  "SHOW SCHEMAS [like]",
  "SHOW STATUS [like]",
  "SHOW VARIABLES [like]",
  "SHOW GLOBAL VARIABLES [like]",
  "SHOW SESSION VARIABLES [like]",
  "SHOW CREATE TABLE n",
  "SHOW TABLE n STATUS",
  "SHOW TABLE n SETTINGS",
  "SHOW TABLE n INDEXES",
  "SHOW TABLE STATUS",
  "SHOW COLUMNS FROM n",
  "SHOW FIELDS FROM n",
  "SHOW THREADS",
  "SHOW QUERIES",
  "SHOW VERSION",
  "SHOW PLUGINS",
  "SHOW AGENT STATUS",
  "SHOW COLLATION",
  "SHOW CHARACTER SET",
  "SHOW PERMISSIONS",
  "SHOW LOCKS",
  "SHOW SOURCES",
  "SHOW MVS",
].map((form) => form.split(" "));

const CALLS = new Set("KEYWORDS SUGGEST QSUGGEST PQ SNIPPETS".split(" "));

const READS = new Set("SELECT SHOW DESC DESCRIBE EXPLAIN".split(" "));

/** Whether a statement changes nothing by what it is, whatever the connection may do. */
export function onlyReads({ pieces }: Statement): boolean {
  const first = wordAt(pieces, 0) ?? "";
  return READS.has(first) || (first === "CALL" && CALLS.has(wordAt(pieces, 1) ?? ""));
}

const isNamed = (piece: Piece | undefined): boolean => piece?.kind === "word" || piece?.kind === "name";

/** Whether the pieces from `at` on are what `form` says from `part` on, and nothing behind it. */
function matches(form: readonly string[], pieces: readonly Piece[]): boolean {
  let at = 0;
  for (const part of form) {
    if (part === "[like]") {
      if (at === pieces.length) return true;
      if (wordAt(pieces, at) !== "LIKE" || pieces[at + 1]?.kind !== "text") return false;
      at += 2;
    } else if (part === "n") {
      if (!isNamed(pieces[at])) return false;
      at += 1;
      // A cluster or the one database in front of the name.
      if (/^[.:]$/.test(pieces[at]?.value ?? "") && isNamed(pieces[at + 1])) at += 2;
    } else if (part === "t") {
      if (pieces[at]?.kind !== "text") return false;
      at += 1;
    } else {
      if (part === "=" ? pieces[at]?.value !== part : wordAt(pieces, at) !== part) return false;
      at += 1;
    }
  }
  return at === pieces.length;
}

const opens = (piece: Piece | undefined): boolean => piece?.kind === "sign" && piece.value === "(";
const isStar = (piece: Piece | undefined): boolean => piece?.kind === "sign" && piece.value === "*";

/** The other name of the table at `at`, in small letters: undefined where it has none. */
function otherName(pieces: readonly Piece[], at: number): string | undefined {
  let next = /^[.:]$/.test(pieces[at + 1]?.value ?? "") ? at + 3 : at + 1;
  if (wordAt(pieces, next) === "AS") next += 1;
  const piece = pieces[next];
  return piece !== undefined && isNamed(piece) ? lower(piece.value) : undefined;
}

/** Whether a SELECT uses the name `t` for a table, which 27.1.5 does not take, beside a quoted text with one of these. */
function changesTexts({ text, pieces }: Statement): boolean {
  const uses = pieces.some((_, at) => {
    if (wordAt(pieces, at) === "FROM") return otherName(pieces, at + 1) === "t";
    return wordAt(pieces, at) === "T" && pieces[at + 1]?.value === "." && isStar(pieces[at + 2]);
  });
  return uses && pieces.some(({ kind, start, end }) => kind === "text" && OF_AN_ALIAS.test(text.slice(start, end)));
}

/** The first name with a bracket behind it that `known` does not have. */
function unknownCall(pieces: readonly Piece[], known: (name: string) => boolean): string | undefined {
  return pieces.find((piece, at) => isNamed(piece) && opens(pieces[at + 1]) && !known(lower(piece.value)))?.value;
}

/** Whether a call of KNN has a quoted text among what stands in its brackets. */
function searchesByText(pieces: readonly Piece[]): boolean {
  let inside: number | undefined;
  return pieces.some(({ kind, value, depth }, at) => {
    if (inside !== undefined && depth <= inside && value === ")") inside = undefined;
    if (inside !== undefined) return kind === "text";
    if (isNamed(pieces[at]) && lower(value) === "knn" && opens(pieces[at + 1])) inside = depth;
    return false;
  });
}

/** What a statement is called in its refusal: its first word, and the one behind it where that says what it is. */
function calledOf(pieces: readonly Piece[]): string {
  const more = /^(?:SHOW|CALL)$/.test(wordAt(pieces, 0) ?? "") && isNamed(pieces[1]);
  return pieces
    .slice(0, more ? 2 : 1)
    .map(({ value }) => value)
    .join(" ");
}

const notKnown = (name: string): Error =>
  refusedBeforeSend(
    shownSentence(
      `${name.slice(0, 100)} is not a read this package knows, and this connection is read-only: ${TURN_OFF}`,
    ),
  );

/** Refuses a setting that names a library: a filter of words, or a ranker that is none of the server's. */
function refuseLibraries(pieces: readonly Piece[]): void {
  for (const [at, piece] of pieces.entries()) {
    const name = isNamed(piece) ? lower(piece.value) : "";
    if (name === "token_filter" || name === "token_filter_options") throw refusedBeforeSend(LIBRARY);
    if (name !== "ranker" || pieces[at + 1]?.value !== "=") continue;
    const [ranker, , formula] = pieces.slice(at + 2, at + 5);
    if (ranker === undefined || !RANKERS.has(lower(ranker.value))) throw refusedBeforeSend(LIBRARY);
    if (!opens(pieces[at + 3])) continue;
    const called = unknownCall(
      readStatement(formula?.value ?? "").pieces,
      (each) => FUNCTIONS.has(each) || RANKER_FUNCTIONS.has(each),
    );
    if (called !== undefined) throw notKnown(called);
  }
}

function refuseSelect(pieces: readonly Piece[]): void {
  if (pieces.some((piece, at) => isNamed(piece) && lower(piece.value) === "hybrid_match" && opens(pieces[at + 1]))) {
    throw refusedBeforeSend(VECTOR);
  }
  if (searchesByText(pieces)) throw refusedBeforeSend(VECTOR);
  if (pieces.some(({ kind, value }, at) => kind === "text" && !isSearched(pieces, at) && adds(value))) {
    throw refusedBeforeSend(HIDDEN);
  }
  refuseLibraries(pieces);
  const isRanker = (at: number): boolean =>
    pieces[at - 1]?.value === "=" && lower(pieces[at - 2]?.value ?? "") === "ranker";
  const called = unknownCall(
    pieces.filter((_, at) => !isRanker(at)),
    (name) => FUNCTIONS.has(name),
  );
  if (called !== undefined) throw notKnown(called);
}

/**
 * Passes `statement`, or refuses it before anything is sent.
 *
 * @throws {ManticoreError} Naming why it is not sent on this connection.
 */
export function refuseWrite({
  readOnly,
  statement,
}: {
  readonly readOnly: boolean;
  readonly statement: Statement;
}): void {
  const { pieces } = statement;
  const [first, second] = [wordAt(pieces, 0), wordAt(pieces, 1)];
  if (first !== undefined && OF_A_SESSION.has(first)) throw refusedBeforeSend(SESSION);
  if (first === "SET" && second !== "GLOBAL") throw refusedBeforeSend(SESSION);
  if (first === "DEBUG") throw refusedBeforeSend(DEVELOPERS);
  if (first === "UPDATE" && (otherName(pieces, 1) ?? "set") !== "set") throw refusedBeforeSend(RENAMED);
  if (first === "SELECT" && changesTexts(statement)) throw refusedBeforeSend(STAR);
  if (!readOnly) return;
  if (pieces.some(({ value }) => /load_files/i.test(value))) throw refusedBeforeSend(FILES);
  if (first === "SELECT") return refuseSelect(pieces);
  const isCall = first === "CALL" && CALLS.has(second ?? "") && opens(pieces[2]);
  if (!isCall && !FORMS.some((form) => matches(form, pieces))) throw notKnown(calledOf(pieces));
}
