/**
 * What an answer that is an error becomes. rqlite says what was wrong in the member `error`, or as a plain text where
 * the status is no success. Nothing else of an answer is ever quoted.
 */
import { memberAt } from "./answer";
import { asSentence, notRqlite, RqliteError, unsettled } from "./errors";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes: SQLite repeats a name whole, however long. */
const MAX_QUOTED = 2_000;

export type Purpose = "read" | "write" | "status";

const SIGN_IN_ASKED = "The server asks for a user name and a password.";
const REFUSED: Readonly<Record<Purpose, string>> = Object.freeze({
  read: "The server refused the user name, the password, or the permission query, which every read needs.",
  write:
    "The server refused this user the permission execute, which a write needs, or the password has changed. Nothing was run.",
  status: "The server refused this user the permission status.",
});
const NO_LEADER = "The cluster has no leader, so rqlite answers no statement. Nothing was run.";
const SPEAKS_TLS = "The port speaks TLS. Choose an SSL mode under SSL / TLS.";
const OVER_TIME = "The statement took longer than its time, and the server ended it.";
const LEADER_SILENT = "The node gave up waiting for the leader.";
const LEADER_LOST = "The node could not reach the leader.";
const NO_PARAMETERS = "This package sends no parameters: write the value in the statement.";

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The failure of a statement SQLite refused. */
export function statementRefused(words: string, secretForms: readonly string[]): RqliteError {
  if (words === "query timeout") return new RqliteError("timeout", OVER_TIME);
  const quoted = asSentence(quotedText(words, secretForms));
  return new RqliteError(
    "query",
    words.startsWith("not enough args to execute query") ? `${quoted} ${NO_PARAMETERS}` : quoted,
  );
}

/**
 * The failure of a request a node handed to the leader and lost. Each release words it in its own way, with addresses
 * inside the cluster.
 */
function leaderFailure(words: string): RqliteError | undefined {
  if (words.endsWith("i/o timeout")) return unsettled("timeout", LEADER_SILENT);
  const isLost =
    /^(?:node failed to process \w+ on remote node at \S+: )?(?:(?:pool get: )?dial tcp|(?:read|write) protobuf)/;
  return isLost.test(words) ? unsettled("connection", LEADER_LOST) : undefined;
}

/** Whether a node that answers so did nothing with the request. */
const DID_NOTHING: ReadonlySet<number> = new Set([400, 401, 405]);

export interface Refusal {
  readonly status: number;
  readonly text: string;
  /** Whether the answer states a version of rqlite. */
  readonly ofRqlite: boolean;
}

/** The failure of an answer whose status is no success. */
export function refusalOf(
  { status, text, ofRqlite }: Refusal,
  purpose: Purpose,
  { secretForms, signsIn }: { readonly secretForms: readonly string[]; readonly signsIn: boolean },
): RqliteError {
  const words = text.trim();
  // Go's own server answers so, before rqlite sees the request.
  if (status === 400 && words.includes("HTTP request to an HTTPS server")) {
    return new RqliteError("connection", SPEAKS_TLS);
  }
  if (!ofRqlite) return notRqlite();
  if (status === 401) {
    if (!signsIn) return new RqliteError("authentication", SIGN_IN_ASKED);
    return new RqliteError(purpose === "read" ? "authentication" : "permission", REFUSED[purpose]);
  }
  // A node writes this before it hands the request to the leader; rqlite 8 with a word before it and another status.
  if (status >= 500 && /^(?:leader address: )?leader not found$/.test(words))
    return new RqliteError("connection", NO_LEADER);
  const lost = leaderFailure(words);
  if (lost !== undefined) return lost;
  const said = words === "" ? `The server answered HTTP ${status}.` : asSentence(quotedText(words, secretForms));
  return DID_NOTHING.has(status) ? new RqliteError("query", said) : unsettled("database", said);
}

/** The failure an answer tells beside its results, with the status of a success: the node, not SQLite, said it. */
export function nodeRefusal(body: unknown, secretForms: readonly string[]): RqliteError | undefined {
  const words = memberAt(body, "error");
  if (typeof words !== "string") return undefined;
  const lost = leaderFailure(words);
  if (lost !== undefined) return lost;
  const said = asSentence(quotedText(words, secretForms));
  return words === "disallowed pragma" ? new RqliteError("query", said) : unsettled("database", said);
}
