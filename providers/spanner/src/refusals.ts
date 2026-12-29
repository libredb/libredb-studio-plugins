/**
 * What a gRPC status says, as one of the package's failures: its kind, a sentence, and the place in the statement
 * where the server names one. The server's own words pass `Secrets.clean`; what they repeat of the statement and the
 * names of sessions are taken out of them.
 */
import { asSentence, type FailureFacts, type Place, SpannerError } from "./errors";
import type { Secrets } from "./secrets";

/** The numbers of gRPC's statuses the package reads. */
export const CODE = Object.freeze({
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
});

const DEFINITE: ReadonlySet<number | undefined> = new Set([
  CODE.INVALID_ARGUMENT,
  CODE.NOT_FOUND,
  CODE.ALREADY_EXISTS,
  CODE.PERMISSION_DENIED,
  CODE.FAILED_PRECONDITION,
  CODE.ABORTED,
  CODE.OUT_OF_RANGE,
  CODE.UNAUTHENTICATED,
]);

/**
 * Whether the server itself refused the call that failed with `error`, so that what the call asked for was not done.
 * Every other status can also be the end of a connection, or gRPC's own, and says nothing of the call.
 */
export function isDefinite(error: unknown): boolean {
  return error instanceof SpannerError && DEFINITE.has(error.facts.code);
}

/** What the trailers of a failed call say beside its status. */
export interface StatusDetails {
  readonly sqlState?: string;
  readonly retryAfterMs?: number;
}

/** The connection a sentence speaks of. */
export interface Spoken {
  readonly emulator: boolean;
  readonly instance: string;
  readonly database: string;
  readonly secrets: Secrets;
}

const MAX_WORDS = 2_000;
const PLACE = / ?\[at (\d{1,7}):(\d{1,7})\]/;
const DDL_PLACE = /on line (\d{1,7}), column (\d{1,7})/;
const DDL_REPEATS = /^(Error parsing Spanner DDL statement:)[\s\S]* : (Syntax error)/;
const SESSION = /projects\/[^\s/]+\/instances\/[^\s/]+\/databases\/[^\s/]+\/sessions\/[\w.-]+/g;
const NETWORK = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET)\b/;
const CERTIFICATE = /certificate|altname|self.signed/i;

/** The server's words without what they repeat of the statement, and the place they name. */
export function readWords(details: string): { readonly words: string; readonly place?: Place } {
  const marked = PLACE.exec(details);
  if (marked !== null) {
    return { words: details.slice(0, marked.index), place: { line: Number(marked[1]), column: Number(marked[2]) } };
  }
  const short = details.replace(DDL_REPEATS, "$1 $2").replace(/^\[ERROR\] /, "");
  const placed = DDL_PLACE.exec(short);
  return placed === null
    ? { words: short }
    : { words: short, place: { line: Number(placed[1]), column: Number(placed[2]) } };
}

const TAB = 8;

/**
 * The place in `text`, counted from 1 in UTF-16 code units, or nothing where the text has no such place. A line ends
 * at a line feed, a carriage return or both; a column is a character, and a tab goes on to the next column of tabs.
 */
export function positionOf(text: string, { line, column }: Place): number | undefined {
  let at = 0;
  for (let ended = 1; ended < line; ended += 1) {
    while (at < text.length && text[at] !== "\n" && text[at] !== "\r") at += 1;
    if (at >= text.length) return undefined;
    at += text[at] === "\r" && text[at + 1] === "\n" ? 2 : 1;
  }
  let reached = 1;
  while (reached < column) {
    const code = text.codePointAt(at);
    if (code === undefined || code === 10 || code === 13) return undefined;
    reached += code === 9 ? TAB - ((reached - 1) % TAB) : 1;
    at += code > 0xffff ? 2 : 1;
  }
  return reached === column ? at + 1 : undefined;
}

/** `error` with the place it names counted out in `text`, the statement it came of. */
export function placedIn(error: unknown, text: string): unknown {
  if (!(error instanceof SpannerError) || error.facts.place === undefined) return error;
  const position = positionOf(text, error.facts.place);
  return position === undefined ? error : new SpannerError(error.kind, error.message, { ...error.facts, position });
}

const UNREACHED = (emulator: boolean) =>
  emulator ? "The emulator could not be reached" : "Spanner could not be reached";

export const SENTENCES = Object.freeze({
  noInstance: (id: string) => `There is no such instance: ${id}.`,
  noDatabase: (id: string) => `There is no such database in this instance: ${id}.`,
  noSession: "Spanner no longer knows this session.",
  token: "Google refused the token. It may be wrong, expired or revoked.",
  time: "The statement ran longer than the time limit of the connection and was ended.",
  ended: "The call was ended.",
  internal: "Spanner answered with an internal error.",
  certificate: "The TLS connection was not made: the certificate of the server could not be verified.",
  largePart: "One part of the answer is larger than 32 MiB, more than the package reads. Ask for fewer columns.",
  pings: "The server ended the connection while the call was silent.",
});

/** A failed call as the package's failure. `details` is the status's own text. */
export function refusalOf(code: number, details: string, more: StatusDetails, spoken: Spoken): SpannerError {
  const { words, place } = readWords(details.slice(0, 65_536));
  const said = spoken.secrets.clean(words.replace(SESSION, "the session")).trim();
  const shown = asSentence(
    said.length > MAX_WORDS ? `${said.slice(0, MAX_WORDS)}...` : said || "Spanner gave no reason",
  );
  const facts: FailureFacts = { code, ...(place === undefined ? {} : { place }), ...more };
  switch (code) {
    case CODE.NOT_FOUND:
      if (/^Session not found\b/i.test(details)) {
        return new SpannerError("connection", SENTENCES.noSession, { ...facts, sessionGone: true });
      }
      if (/^Instance not found\b/i.test(details)) {
        return new SpannerError("connection", SENTENCES.noInstance(spoken.instance), facts);
      }
      if (/^Database not found\b/i.test(details)) {
        return new SpannerError("connection", SENTENCES.noDatabase(spoken.database), facts);
      }
      return new SpannerError("query", shown, facts);
    case CODE.PERMISSION_DENIED:
      return new SpannerError("permission", shown, facts);
    case CODE.UNAUTHENTICATED:
      return new SpannerError("authentication", SENTENCES.token, facts);
    case CODE.DEADLINE_EXCEEDED:
      return new SpannerError("timeout", SENTENCES.time, facts);
    case CODE.CANCELLED:
      return new SpannerError("cancelled", SENTENCES.ended, facts);
    case CODE.RESOURCE_EXHAUSTED:
      if (/^Received message larger than max/.test(details)) {
        return new SpannerError("byte-budget-refusal", SENTENCES.largePart, facts);
      }
      if (/^Bandwidth exhausted|excess pings|too_many_pings/.test(details)) {
        return new SpannerError("connection", SENTENCES.pings, facts);
      }
      return new SpannerError("query", shown, facts);
    case CODE.UNAVAILABLE: {
      if (CERTIFICATE.test(details)) return new SpannerError("connection", SENTENCES.certificate, facts);
      const reason = NETWORK.exec(details);
      const because = reason === null ? "" : ` (${reason[1]})`;
      return new SpannerError("connection", `${UNREACHED(spoken.emulator)}${because}.`, facts);
    }
    case CODE.INTERNAL:
    case CODE.UNKNOWN:
      return new SpannerError("connection", said === "" ? SENTENCES.internal : `${SENTENCES.internal} ${shown}`, facts);
    default:
      return new SpannerError("query", shown, facts);
  }
}
