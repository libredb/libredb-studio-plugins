/**
 * What an answer that is an error becomes. The server says what was wrong in one sentence, and says it with a status of
 * its own or with 200; where the sentence leaves out what helps, the package adds it.
 */
import { asSentence, type FailureFacts, ManticoreError } from "./errors";
import { serverText } from "./server-text";
import { isGrammar, type Piece, wordAt } from "./text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const SIGN_IN_ASKED = "This server asks for a user and a password. Fill in User and Password.";
const SIGN_IN_REFUSED = "The server refused this user or password.";
const TAKES_TLS = "This port takes TLS only. Choose an SSL mode.";
const NOT_THIS_PORT = "This port does not answer as Manticore's HTTP port.";

/** What the package adds behind a sentence of the server's that `form` matches. */
const ADVICE: readonly (readonly [form: RegExp, advice: string])[] = [
  [/connection is read-only/, "This port is opened for reading alone, in the server's configuration."],
  [/can not be updated \(full-text field\)/, "Write the whole row with REPLACE INTO."],
  [/unsupported filter type 'string' on attribute/, "Write a number without quotes."],
  [/no sort order defined/, "Manticore needs ASC or DESC behind each column of ORDER BY."],
  [/offset out of bounds/, "Raise it with OPTION max_matches."],
];
/** Buddy copies rows in parts, and those before the one that failed stay. */
const IN_PARTS = /^Chunk insert failed/;

/** What the server says where it does not know the kind of thing a statement makes, changes or drops, and Buddy does. */
const OF_BUDDY = /^P\d\d: syntax error, .* near '(?:source|materialized|mv|chat model)\b/i;

/** A refusal of the server's own, and the word a statement has beside it where Buddy takes it. */
type Refusal = readonly [error: RegExp, beside?: string];
const ABSENT: Refusal = [/\btable '[^']*' absent\b/];
const NOT_LOCAL = /\bis not found, or not real-time\b/;

/**
 * The writes Buddy carries out for the server, by their first word: most of them in several steps, and some drop a table
 * on the way. Each is known by what the server says of it at the place it does not know, so a mistake elsewhere in the
 * text is none of these.
 */
const BY_BUDDY = new Map<string | undefined, readonly Refusal[]>([
  ["INSERT", [ABSENT]],
  [
    "REPLACE",
    [ABSENT, [/\bunexpected SELECT, expecting VALUES\b/, "FROM"], [/\bunexpected SET, expecting VALUES\b/, "WHERE"]],
  ],
  ["CREATE", [[/ near 'with data\b/i], [/\brequire Buddy\b/], [/ near ':/, "SHARDS"], [OF_BUDDY]]],
  [
    "ALTER",
    [[/\bunexpected tablename, expecting '='/, "RENAME"], [NOT_LOCAL, "LOCAL"], [NOT_LOCAL, "AGENT"], [OF_BUDDY]],
  ],
  ["DROP", [[/\bcontains system table\b/], [OF_BUDDY]]],
  ["TRUNCATE", [[/\brequires an existing RT table\b/]]],
  ["BACKUP", [[/^P\d\d: syntax error|\brequires Manticore Buddy\b/]]],
]);

/**
 * Whether `error` leaves open what became of a write of these pieces: where Buddy is not there, or stops between two
 * steps, the server answers with its own refusal of the text.
 */
export function leavesOpen(pieces: readonly Piece[], error: string): boolean {
  const has = (word: string): boolean =>
    pieces.some((piece, at) => piece.depth === 0 && wordAt(pieces, at) === word && isGrammar(pieces, at));
  const refusals = BY_BUDDY.get(wordAt(pieces, 0)) ?? [];
  return refusals.some(([form, beside]) => form.test(error) && (beside === undefined || has(beside)));
}

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. A long one is not cut
 * before it is looked through, since the cut may leave a part of the password that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return text.length > MAX_READ_KIB * 1_024 ? TOO_LONG : serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The failure for `error`, the server's own sentence, which came with `status`. */
export function refusalOf(
  { status, error }: { readonly status: number; readonly error: string },
  secretForms: readonly string[],
): ManticoreError {
  const facts: FailureFacts = { status, unsettled: IN_PARTS.test(error) };
  if (status === 401) {
    const sentence = secretForms.length === 0 ? SIGN_IN_ASKED : SIGN_IN_REFUSED;
    return new ManticoreError("authentication", sentence, facts);
  }
  if (status === 400 && error.includes("HTTP request was sent to HTTPS port")) {
    return new ManticoreError("config", TAKES_TLS, facts);
  }
  if (status === 501 && error.endsWith("unsupported endpoint")) {
    return new ManticoreError("connection", NOT_THIS_PORT, facts);
  }
  const quoted = asSentence(quotedText(error, secretForms));
  if (status === 403) {
    return new ManticoreError("permission", `${quoted} The right it needs is given with GRANT.`, facts);
  }
  const advice = ADVICE.find(([form]) => form.test(error.slice(0, MAX_READ_KIB * 1_024)))?.[1];
  return new ManticoreError("query", advice === undefined ? quoted : `${quoted} ${advice}`, facts);
}
