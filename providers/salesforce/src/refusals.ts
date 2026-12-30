/**
 * What an answer other than a success is thrown as. The kinds and the sentences follow Salesforce's lists of error
 * codes, of the REST API and of the token endpoint.
 *
 * An error about a statement repeats a piece of it, with the names, addresses and numbers of people somebody asked
 * for, so `cleaned` takes the statement out before a word of it is shown. What it cannot tell from Salesforce's own
 * words may stay: a part of a longer text, or a bare word where no value stands. Studio shows the message to who ran
 * the statement and writes it to its log.
 */
import { type FailureFacts, SalesforceError } from "./errors";
import { lex } from "./lex";
import { ADDRESS_TOO_LONG, type OperationName } from "./operations";
import { serverText } from "./server-text";

const MAX_READ = 65_536;
const MAX_SHOWN = 2_000;

const NOT_SALESFORCE = "The address did not answer as the Salesforce API does.";
const KEY_UNKNOWN = "Salesforce does not know this Consumer Key at this My Domain.";
const SECRET_REFUSED = "Salesforce refused the Consumer Secret.";
const NO_USER =
  "The app has no user to run as. In its Policies, tick Enable Client Credentials Flow and enter a Run As user.";
const SIGN_IN_REFUSED =
  "Salesforce refused the sign-in. The app's flow may be off, or the Run As user may be locked, or kept out by login hours or an IP range.";
/** An app without this scope gets a token too, and each request with it is answered like one whose session ended. */
export const TOKEN_NOT_TAKEN =
  "Salesforce gave a token and its API does not take it. Look first whether the app's OAuth settings have the scope Manage user data via APIs (api).";
export const NO_CALLS_LEFT =
  "The org has used up its API calls, or runs too many long requests at once. Nothing was read. The count covers the last 24 hours.";
export const API_OFF = "The API is not enabled for this org or this user.";
export const NOT_ALLOWED = "The user this app runs as may not do this.";
const NO_SUCH_OBJECT = "The org has no such object, or the user may not see it.";
const RAN_TOO_LONG = "Salesforce stopped the query after its two minutes. Filter on an indexed field.";
const NO_LONGER_HELD = "Salesforce no longer holds the rest of this result. Run the statement again.";
export const VERSION_GONE = "This org no longer serves version 67.0 of the API. The package needs an update.";
const NO_ORG = "Salesforce has no org at this My Domain.";
export const NOT_AVAILABLE = "Salesforce is not available at the moment, perhaps for maintenance.";
const FAILED = "Salesforce failed to answer.";

/** Whether a status says that nobody answers now, or not so many requests. */
const isAway = (status: number): boolean => status === 429 || status === 502 || status === 503;

type Json = Readonly<Record<string, unknown>>;
const objectOf = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The failure for an answer this API does not write. */
export function notSalesforce(): SalesforceError {
  return new SalesforceError("connection", NOT_SALESFORCE);
}

const ERROR_PLACE = /^ERROR at Row:(\d{1,6}):Column:(\d{1,6})$/;
/** What draws nothing or moves the text around it. */
const UNSHOWN = /[\s\p{Cc}\p{Cf}\u2028\u2029]+/gu;

/** The place of a line and a column in `text`, from 1, or undefined where the text has none there. */
function positionOf(text: string, line: number, column: number): number | undefined {
  const lines = text.split("\n");
  if (line < 1 || column < 1 || line > lines.length || column > (lines[line - 1] as string).length + 1)
    return undefined;
  return lines.slice(0, line - 1).reduce((sum, { length }) => sum + length + 1, 0) + column;
}

/**
 * In small letters, each character at its place: the one capital whose small letter is longer is taken for an i, and
 * the small sigma that ends a word for the other one, since what stands behind it decides which is written.
 */
const lowered = (text: string): string => text.replaceAll("\u0130", "i").toLowerCase().replaceAll("\u03c2", "\u03c3");
/** A sign that a word goes on with, but in the scripts that write no space between words. */
const IN_WORD = String.raw`(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}])[\p{L}\p{M}\p{N}_]`;
const ENDS_IN_WORD = new RegExp(`${IN_WORD}$`, "u");
const STARTS_AS_WORD = new RegExp(`^${IN_WORD}`, "u");
/** Whether a word goes on over the place `at`. */
const isInWord = (text: string, at: number): boolean =>
  ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at)) && STARTS_AS_WORD.test(text.slice(at, at + 2));

/** `text` with `'...'` for each of `forms` that stands in it, in whatever case and never as a part of a longer word. */
function withoutForms(text: string, forms: readonly string[]): string {
  let left = text;
  let low = lowered(text);
  for (const form of forms) {
    let [kept, from] = ["", 0];
    for (let at = low.indexOf(form); at >= 0;) {
      const end = at + form.length;
      const isWhole = !isInWord(low, at) && !isInWord(low, end);
      if (isWhole) [kept, from] = [`${kept}${left.slice(from, at)}'...'`, end];
      at = low.indexOf(form, isWhole ? end : at + 1);
    }
    if (from === 0) continue;
    left = kept + left.slice(from);
    low = lowered(left);
  }
  return left;
}

/** What each text of the statement may be repeated as: as it is written and as it reads, with its quotes and without. */
function literalsOf(statement: string): readonly string[] {
  const tokens = lex(statement);
  if ("fault" in tokens) return [];
  const forms = tokens.flatMap(({ kind, text }) => {
    if (kind !== "text") return [];
    const inner = text.slice(1, -1);
    const read = inner.replace(/\\(?:u([0-9A-Fa-f]{4})|([^]))/g, (_all, hex: string | undefined, character: string) =>
      hex === undefined
        ? ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[character.toLowerCase()] ?? character)
        : String.fromCharCode(Number.parseInt(hex, 16)),
    );
    // A pattern of LIKE names what it looks for between its wildcards.
    const bare = read.replace(/^[%_]+|[%_]+$/g, "");
    return [text, `'${read}'`, ...[inner, read, bare].filter(({ length }) => length >= 3)];
  });
  // The longest first, so that no part of one is left where another stands in it.
  return [...new Set(forms)].filter((form) => form !== "''").sort((left, right) => right.length - left.length);
}

const COMPARES: ReadonlySet<string> = new Set("LIKE IN INCLUDES EXCLUDES".split(" "));
const ENDS_VALUE: ReadonlySet<string> = new Set("AND OR SELECT WITH GROUP ORDER LIMIT OFFSET".split(" "));

/** What stands for a value and tells nothing of one. */
const TELLS_NOTHING: ReadonlySet<string> = new Set(["NULL", "TRUE", "FALSE"]);

/** The words and numbers without quotes that stand where a value does, each as it stands alone in a message. */
function bareValuesOf(statement: string): readonly RegExp[] {
  const tokens = lex(statement);
  if ("fault" in tokens) return [];
  const bare = new Set<string>();
  let inValue = false;
  for (const { kind, text } of tokens) {
    const word = kind === "word" ? text.toUpperCase() : undefined;
    if ((kind === "sign" && "=<>!".includes(text)) || (word !== undefined && COMPARES.has(word))) inValue = true;
    else if (word !== undefined && ENDS_VALUE.has(word)) inValue = false;
    else if (inValue && (kind === "value" || (word !== undefined && !TELLS_NOTHING.has(word)))) bare.add(text);
  }
  // One of two letters is taken out only in quotes: it may be a word of the sentence.
  return [...bare].map((text) => {
    const escaped = text.replace(/[.+]/g, "\\$&");
    return new RegExp(text.length < 3 ? `'${escaped}'` : `'${escaped}'|(?<![\\w'])${escaped}(?![\\w'])`, "gi");
  });
}

/** The lines of a message, and which of them name a place. */
function linesOf(message: string): { readonly lines: readonly string[]; readonly places: readonly number[] } {
  const lines = message.split(/\r\n|\n|\r/).map((line) => line.trim());
  return { lines, places: lines.flatMap((line, at) => (ERROR_PLACE.test(line) ? [at] : [])) };
}

/** Salesforce's words about `statement` without the statement, and where they place the fault. */
function cleaned(
  message: string,
  statement: string,
  secretForms: readonly string[],
): { readonly words: string; readonly position?: number } {
  if (message.length > MAX_READ) return { words: serverText(message, []) };
  const literals = literalsOf(statement);
  const bareValues = bareValuesOf(statement);
  const forms = [...new Set(literals.map(lowered))];
  const without = (text: string): string => withoutForms(text, forms);
  // The texts go first, since one may hold a line break and the very words of a place. Where one is a part of those
  // words, as 'Row' is, the place is looked for with the texts still there.
  const bare = linesOf(without(message));
  const isWritten = literals.some((each) => each.includes("ERROR at Row:"));
  const { lines, places } = bare.places.length > 0 || isWritten ? bare : linesOf(message);
  const last = places.at(-1);
  // Of two such lines one may be written in the statement, and nothing says which.
  const [, row, column] = (places.length === 1 && ERROR_PLACE.exec(lines[last as number] as string)) || [];
  const position = row === undefined ? undefined : positionOf(statement, Number(row), Number(column));
  const repeated = `${statement}\n${without(statement)}`;
  const kept = lines.slice(last === undefined ? 0 : last + 1);
  const left = without((last === undefined ? bare.lines : kept).filter((line) => !repeated.includes(line)).join(" "));
  const words = bareValues.reduce((text, each) => text.replaceAll(each, "'...'"), left);
  const safe = serverText(words, secretForms).replace(UNSHOWN, " ").trim().slice(0, MAX_SHOWN).toWellFormed();
  return { words: safe, ...(position === undefined ? {} : { position }) };
}

export interface RefusalContext {
  readonly operation: OperationName;
  /** The statement that was sent, where the request carried one or goes on with one. */
  readonly statement?: string | undefined;
  readonly secretForms: readonly string[];
}

const CODE = /^[A-Z_]{1,60}$/;
/** The digits of the number a server fault is reported by, of which nothing else is shown. */
const ERROR_ID = /\bErrorId\b[^0-9\n]{0,60}(\d{1,20}(?:-\d{1,20})?)/;

/** The failure an answer with a status other than 200 is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): SalesforceError {
  const { operation, statement = "", secretForms } = context;
  const entry = Array.isArray(body) ? objectOf(body[0]) : undefined;
  const named = textOf(entry?.errorCode);
  const code = CODE.test(named) ? named : undefined;
  const message = textOf(entry?.message);
  const refusal = (kind: SalesforceError["kind"], sentence: string, facts: FailureFacts = {}) =>
    new SalesforceError(kind, sentence, { ...(code === undefined ? {} : { code }), ...facts });

  switch (code) {
    case "REQUEST_LIMIT_EXCEEDED":
      return refusal("query", NO_CALLS_LEFT);
    case "API_DISABLED_FOR_ORG":
    case "API_CURRENTLY_DISABLED":
      return refusal("permission", API_OFF);
    case "QUERY_TIMEOUT":
      return refusal("timeout", RAN_TOO_LONG);
    case "INVALID_QUERY_LOCATOR":
      return refusal("query", NO_LONGER_HELD);
  }
  if (status === 414 || status === 431) return refusal("query", ADDRESS_TOO_LONG);
  if (status === 420) return refusal("connection", NO_ORG);
  if (status === 410 || (status === 404 && operation === "root")) return refusal("connection", VERSION_GONE);
  if (isAway(status)) return refusal("connection", NOT_AVAILABLE);
  if (status >= 500) {
    const id = ERROR_ID.exec(message)?.[1];
    const help = id === undefined ? "" : ` Its error number may help Salesforce's support: ${id}.`;
    return refusal("connection", `${FAILED}${help}`);
  }
  if (entry === undefined || (code === undefined && message === "")) return notSalesforce();
  if (status === 401) return refusal("authentication", TOKEN_NOT_TAKEN);
  if (status === 403 || code === "INSUFFICIENT_ACCESS") return refusal("permission", NOT_ALLOWED);
  if (status === 404 && operation === "describe") return refusal("query", NO_SUCH_OBJECT);
  const { words, position } = cleaned(message, statement, secretForms);
  if (words === "") {
    return refusal("query", `Salesforce refused the query${code === undefined ? "" : ` (${code})`}.`, {
      ...(position === undefined ? {} : { position }),
    });
  }
  return refusal("query", words, position === undefined ? {} : { position });
}

/** Whether an answer says that the token's session is over, so that a new one may be asked for. */
export function isSessionOver(status: number, body: unknown): boolean {
  return status === 401 && Array.isArray(body) && objectOf(body[0])?.errorCode === "INVALID_SESSION_ID";
}

/** The failure for the token endpoint's answer. Its description is matched and never shown. */
export function tokenRefusalOf(status: number, body: unknown): SalesforceError {
  if (status === 420) return new SalesforceError("connection", NO_ORG);
  if (isAway(status)) return new SalesforceError("connection", NOT_AVAILABLE);
  if (status >= 500) return new SalesforceError("connection", FAILED);
  const { error, error_description: description } = objectOf(body) ?? {};
  if (typeof error !== "string") return notSalesforce();
  if (error === "invalid_client_id") return new SalesforceError("authentication", KEY_UNKNOWN);
  if (error === "invalid_client") return new SalesforceError("authentication", SECRET_REFUSED);
  const noUser = /no client credentials user enabled/i.test(textOf(description));
  return new SalesforceError("authentication", noUser ? NO_USER : SIGN_IN_REFUSED);
}
