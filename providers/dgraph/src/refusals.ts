/**
 * What an answer that is no success becomes. Dgraph says nearly every failure with the status of a success, in one
 * text, which is quoted only as `serverText` lets it through.
 */
import { memberOf } from "./answer";
import type { SignIn } from "./connection-options";
import { asSentence, DgraphError, notDgraph } from "./errors";
import { DGRAPH_ROUTES, type DgraphRequest } from "./routes";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 1_000;

/**
 * The word for a password does not stand in what a wrong sign-in is told: it is the password `groot` begins with, and
 * Studio withholds a sentence that holds the connection's own.
 */
const WRONG_SIGN_IN =
  "Dgraph refused the sign-in. The user, what was entered with it or the namespace is wrong, or this server has no access control lists: leave User empty then.";
const TWO_SECRETS =
  "This server asks for its security token at the sign-in of a user, and this version of the provider sends one or the other.";
const NEEDS_USER = "This server asks for a user. Enter User and Password.";
const NEEDS_TOKEN = "This server asks for its security token. Leave User empty and enter the token as the password.";
const OTHER_TOKEN = "This server did not take the token in Password as its security token.";
const ENDED = "Dgraph no longer accepts this sign-in.";
const OWN_LIMIT =
  "Dgraph ended the query at its own limit. Narrow it, or have the operator of the server raise query-timeout.";
const TLS_PORT = "This port speaks TLS. Choose an SSL mode under SSL / TLS.";
const NO_WORD = "Dgraph failed without a word.";

/** What is known of the request that failed. */
export interface Asked {
  readonly request: DgraphRequest;
  readonly signIn: SignIn["by"];
  /** Every form of the credential a text of the server is searched for. */
  readonly secretForms: readonly string[];
}

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  const quoted = serverText(text, secretForms).trim().replaceAll(/\s+/g, " ");
  return shownSentence(quoted.length > MAX_QUOTED ? `${quoted.slice(0, MAX_QUOTED)}...` : quoted);
}

/** The words of Dgraph without the marks of how it passes an error on. */
const bare = (words: string): string =>
  words.replace(/^resolving \w+ failed because /, "").replace(/^(?:rpc error: code = \w+ desc = |: )+/, "");

interface Placed {
  /** Where the fault is in the text, counted from 1. */
  readonly position?: number;
  readonly words: string;
}

/** Where a line of Dgraph's begins in `text`, which counts a CR and a LF as a line each, or undefined for none. */
function lineStart(text: string, line: number): number | undefined {
  const ends = /[\r\n]/g;
  for (let left = line - 1; left > 0; left -= 1) if (ends.exec(text) === null) return undefined;
  return ends.lastIndex;
}

/** The place in `text` that `bytes` bytes of UTF-8 behind `start` come to. */
function behindBytes(text: string, start: number, bytes: number): number {
  let at = start;
  for (let left = bytes; left > 0 && at < text.length;) {
    const sign = String.fromCodePoint(text.codePointAt(at) as number);
    left -= Buffer.byteLength(sign, "utf8");
    at += sign.length;
  }
  return at;
}

/**
 * The place and the words of a fault in `statement`. Dgraph looks at the text without the blanks around it, repeats it
 * in front of some faults, and counts bytes from 0. The sentence says the line and the column an editor shows.
 */
function placed(message: string, statement: string): Placed {
  const text = statement.trim();
  const repeated = `while lexing ${text}`;
  const isRepeated = message.startsWith(repeated);
  const rest = isRepeated ? message.slice(repeated.length) : message;
  const [whole, line, column] = /^(?: at )?line (\d{1,7}) column (\d{1,7}): /.exec(rest) ?? [];
  if (whole === undefined) return { words: isRepeated ? rest : message };
  const words = rest.slice(whole.length);
  const start = Number(line) === 0 ? undefined : lineStart(text, Number(line));
  if (start === undefined) return { words };
  const before = statement.length - statement.trimStart().length;
  const position = before + behindBytes(text, start, Number(column)) + 1;
  const lines = statement.slice(0, position - 1).split(/\r\n|\r|\n/);
  return { position, words: `Line ${lines.length}, column ${(lines.at(-1)?.length ?? 0) + 1}: ${words}` };
}

/** What Dgraph writes in front of the words of its refusals, and never in front of words it repeats from a query. */
const BEFORE_REFUSAL =
  /^(?:resolving \w+ failed because |Error: |rpc error: (?:code = \w+ desc = )?|: |while running ToJson: |Couldn't evaluate @normalize directive - |the server is in |(?:the )?[\w-]+(?: capability)? $)*$/;

/**
 * Whether `message` refuses with `words`. Many of Dgraph's messages repeat the query, or a value of it, so where the
 * query has these words too, they count only at the place where Dgraph says its own.
 */
function refusesWith(words: RegExp, message: string, { request }: Asked): boolean {
  const found = words.exec(message);
  if (found === null) return false;
  return request.route !== "query" || !words.test(request.text) || BEFORE_REFUSAL.test(message.slice(0, found.index));
}

function refusedSignIn(message: string, asked: Asked): string | undefined {
  const { signIn } = asked;
  if (refusesWith(/invalid username or password/, message, asked)) return WRONG_SIGN_IN;
  if (refusesWith(/Invalid X-Dgraph-AuthToken/, message, asked)) return TWO_SECRETS;
  if (refusesWith(/no accessJwt available/, message, asked)) return NEEDS_USER;
  if (refusesWith(/requires an identified caller/, message, asked))
    return signIn === "token" ? OTHER_TOKEN : NEEDS_TOKEN;
  return undefined;
}

/** The failure for `message`, what Dgraph says went wrong. */
function failureOf(message: string, asked: Asked): DgraphError {
  const { request, secretForms } = asked;
  const signInRefusal = refusedSignIn(message, asked);
  if (signInRefusal !== undefined) return new DgraphError("authentication", signInRefusal);
  const quoted = (words: string): string => asSentence(quotedText(bare(words), secretForms));
  if (refusesWith(/\bcode = Unauthenticated\b/, message, asked)) {
    return new DgraphError("authentication", `${ENDED} Dgraph says: ${quoted(message)}`, { isTokenRefused: true });
  }
  if (refusesWith(/\bcode = PermissionDenied\b|\bOnly guardians\b/, message, asked)) {
    return new DgraphError("permission", `This user may not ${DGRAPH_ROUTES[request.route].does}. ${quoted(message)}`);
  }
  if (request.route !== "query") return new DgraphError("database", quoted(message));
  if (refusesWith(/context deadline exceeded/, message, asked)) return new DgraphError("timeout", OWN_LIMIT);
  if (refusesWith(/Exceeded query edge limit|too many results|429 Too Many Requests|draining mode/, message, asked)) {
    return new DgraphError("database", quoted(message));
  }
  const { position, words } = placed(message, request.text);
  return new DgraphError("query", quoted(words), position === undefined ? {} : { position });
}

/** The failure an answer's `errors` say, of which the first is the cause. */
export function failureIn(errors: unknown, asked: Asked): DgraphError {
  const message = memberOf(Array.isArray(errors) ? errors[0] : undefined, "message");
  if (typeof message !== "string") return notDgraph();
  return message.trim() === "" ? new DgraphError("database", NO_WORD) : failureOf(message, asked);
}

/** The failure for an answer of another status than that of a success. */
export function refusalOf(status: number, body: string, { secretForms }: Asked): DgraphError {
  if (status === 400 && body.startsWith("Client sent an HTTP request to an HTTPS server")) {
    return new DgraphError("connection", TLS_PORT);
  }
  const isPage = /^\s*</.test(body);
  if (status === 503 && body.trim() !== "" && !isPage) {
    return new DgraphError("database", asSentence(quotedText(body, secretForms)));
  }
  if (status === 404) return notDgraph({ isWithheld: true });
  if (status === 401 || status === 403) {
    const sentence = `The server or the proxy in front of it refused the sign-in with HTTP ${status}. Check how this connection signs in.`;
    return new DgraphError("authentication", sentence, { isWithheld: true });
  }
  return new DgraphError(
    "connection",
    `The server answered HTTP ${status}, and not as Dgraph does. Check Host, Port and Path prefix.`,
  );
}
