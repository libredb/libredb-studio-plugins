/**
 * What an answer that is an error becomes. CrateDB names the class of an error in front of its words and gives it a
 * code. A refusal of the sign-in is a plain text.
 */
import { errorOf, type ServerError } from "./answer";
import { asSentence, CratedbError, type CratedbErrorKind, type FailureFacts, notCratedb } from "./errors";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 1_000;
/** The longest list of what the parser would have taken that is still of use. */
const MAX_EXPECTED = 120;

const SIGN_IN_REFUSED = "The server refused the user name or the password.";
const NO_RULE =
  "The server has no rule that lets this user in from here with what was sent. Check the password, and whether it asks for TLS or a client certificate.";
const OUT_OF_SIGHT = "A name this user has no right to is answered in the same way.";
const OWN_LIMIT = "The server ended the statement at its own time limit.";
const ENDED = "The statement was ended on the server.";
const READ_ONLY_NODE = "This node takes reads alone (node.sql.read_only).";
const TOO_LARGE = "The server takes no request of this size.";
const NO_WORDS = "The server failed without a word.";

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  const quoted = serverText(text, secretForms).trim().replaceAll(/\s+/g, " ");
  return shownSentence(quoted.length > MAX_QUOTED ? `${quoted.slice(0, MAX_QUOTED)}...` : quoted);
}

interface Read {
  /** The class of the error. */
  readonly name: string;
  readonly words: string;
  readonly place?: readonly [line: number, column: number];
}

/** The words of an error without the class in front of them, which stays where nothing else is said. */
function readOf(text: string): Read {
  const [, name = "", inner = text] = /^(\w+)\[([\s\S]*)\]$/.exec(text) ?? [];
  const [whole = "", line, column] = /^line (\d{1,7}):(\d{1,7}): /.exec(inner) ?? [];
  const words = inner.slice(whole.length);
  const at = words.indexOf(" expecting {");
  const short = at !== -1 && words.length - at > MAX_EXPECTED ? words.slice(0, at) : words;
  return {
    name,
    words: short === "null" || short === "" ? name : short,
    ...(line === undefined || column === undefined ? {} : { place: [Number(line), Number(column)] }),
  };
}

/** What tells an error that is not the statement's fault, with what stands in front of the server's words. */
const TOLD: Readonly<Record<number, readonly [CratedbErrorKind, string]>> = Object.freeze({
  4010: ["permission", "The server does not allow this for the user of the connection: "],
  4011: ["permission", "The server does not allow this for the user of the connection: "],
  5002: ["database", "A part of this table is not available now: "],
});

function failureOf({ code, words: text }: ServerError, secretForms: readonly string[], facts: FailureFacts) {
  const { name, words, place } = readOf(text);
  const found = { ...facts, code, place };
  // Its code is another one in each major version.
  if (name === "JobKilledException") {
    const killed = { ...found, unsettled: false, isKilled: true };
    return words.includes("statement_timeout")
      ? new CratedbError("timeout", OWN_LIMIT, killed)
      : new CratedbError("database", ENDED, killed);
  }
  // The package's own words, since the statement is in the editor already.
  if (code === 4031) return new CratedbError("permission", READ_ONLY_NODE, found);
  const quoted = asSentence(quotedText(words, secretForms) || NO_WORDS);
  const [kind, before] = TOLD[name === "UnavailableShardsException" ? 5002 : code] ?? [];
  if (kind !== undefined) return new CratedbError(kind, `${before}${quoted}`, found);
  if (facts.status === 503) {
    return new CratedbError("database", `The server is not ready yet, or a part of it is away: ${quoted}`, found);
  }
  if (code === 4041 || code === 4045) return new CratedbError("query", `${quoted} ${OUT_OF_SIGHT}`, found);
  return new CratedbError((facts.status ?? 0) >= 500 ? "database" : "query", quoted, found);
}

/** The failure of an answer whose status is no success; `body` is its JSON, or undefined for a plain `text`. */
export function refusalOf(
  { status, text, body }: { readonly status: number; readonly text: string; readonly body: unknown },
  secretForms: readonly string[],
): CratedbError {
  const facts = { status, unsettled: status >= 500 };
  const error = errorOf(body);
  if (error !== undefined) return failureOf(error, secretForms, facts);
  if (status === 401) {
    const sentence = text.startsWith("No valid auth.host_based.config entry") ? NO_RULE : SIGN_IN_REFUSED;
    return new CratedbError("authentication", sentence, facts);
  }
  if (status === 413) return new CratedbError("query", TOO_LARGE, facts);
  if (status === 403 || status === 404) return notCratedb(facts);
  return new CratedbError("connection", `The server answered HTTP ${status}. Check Host and Port.`, facts);
}
