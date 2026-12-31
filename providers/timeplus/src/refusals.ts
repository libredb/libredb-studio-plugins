/**
 * What an error of the server becomes: its kind by the server's number, and a sentence of the package's where it knows
 * what to do, else the server's own words, without the number and the version it writes around them.
 */
import { exceptionOf, jsonOf } from "./answer";
import { asSentence, type FailureFacts, TimeplusError, type TimeplusErrorKind } from "./errors";
import { serverText } from "./server-text";
import type { StatementKind } from "./statement";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password. A syntax error repeats the whole statement. */
const MAX_READ = 65_536;

/** The longest list of what could have stood in the place of a mistake that is shown. */
const MAX_CHOICES = 200;

export interface ServerError {
  readonly code: number;
  readonly words: string;
}

/** What is known of the request an error answers. */
export interface RefusalContext {
  readonly secretForms: readonly string[];
  readonly signedIn: boolean;
  /** Of a statement of the editor: what it is, how long it had, and whether its user may change settings. */
  readonly run?: { readonly kind: StatementKind; readonly seconds: number; readonly mayChange: boolean };
}

const FORM = /^Code: (\d{1,6})\. DB::\w+: /;
/** The form of an error of a library under the server, such as one of the network. */
const FORM_BELOW =
  /^(?:Poco|std)::exception\. Code: (\d{1,6}), (?:e\.code\(\) = -?\d{1,10}, |type: [^,]{1,200}, e\.what\(\) = )/i;
/** The numbers of such errors. */
const BELOW: ReadonlySet<number> = new Set([1000, 1001]);

/** The number and the words of an error as the server writes one, or undefined for another text. */
export function errorOf(text: string): ServerError | undefined {
  const form = FORM.exec(text) ?? FORM_BELOW.exec(text);
  if (form === null) return undefined;
  const version = text.lastIndexOf(" (version ");
  const words = text.slice(form[0].length, version === -1 ? undefined : version).trimEnd();
  return { code: Number(form[1]), words: words.replace(/ \([A-Z_\d]{1,100}\)$/, "") };
}

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return serverText(text.slice(0, MAX_READ), secretForms).slice(0, MAX_QUOTED);
}

/** A syntax error without the list of all that could have stood there, where that is a long one. */
function withoutChoices(words: string): string {
  const at = words.indexOf(" Expected one of: ");
  return at === -1 || words.length - at <= MAX_CHOICES ? words : words.slice(0, at);
}

const secondsOf = (count: number): string => `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;

const NEW_ROWS =
  "A read of new rows needs a setting that a read-only connection cannot change. Read the stream without query_mode, or";
const TURN_OFF = "turn off Read-only.";
const OTHER_USER = "use a user that may change settings.";
const OVER_TIME = "The statement took longer than its time and was stopped.";
const WAITS = "It waits for new rows, because the text or a view in it says query_mode = 'streaming'.";
const MAY_WAIT =
  "It may wait for new rows: look for query_mode = 'streaming' in the text and in the views and external streams it reads.";
const NO_SESSION =
  "Proton keeps no session over HTTP, so SET and USE have no effect. Write SETTINGS at the end of the statement, or the database in front of the name.";
const SETTING = /^Cannot modify '(\w{1,100})' setting/;
/** What an error names that ended a read which was still waiting for rows of its source. */
const WAITING = /While executing StreamingStoreSource/;
const SOURCE = /While executing (?!LogStream|KafkaSource|PulsarSource|NATSJetstreamSource|Random|Remote)\w/;

/** What a statement that was out of time is told, by what it was and what it was doing. */
export function overTime(words: string, run: RefusalContext["run"]): string {
  if (run === undefined) return OVER_TIME;
  const time = secondsOf(run.seconds);
  if (run.kind === "insert") {
    return `The INSERT had not ended after ${time} and was stopped. Rows it had stored by then stay.`;
  }
  if (run.kind !== "read" || (SOURCE.test(words) && !WAITING.test(words))) return OVER_TIME;
  return `The read had not ended after ${time} and was stopped. ${WAITING.test(words) ? WAITS : MAY_WAIT}`;
}

/** The kind and the sentence for the numbers the package knows, or undefined where the server's words are the answer. */
function known({ code, words }: ServerError, context: RefusalContext): [TimeplusErrorKind, string] | undefined {
  const { run, signedIn } = context;
  switch (code) {
    case 516:
      return [
        "authentication",
        signedIn
          ? "The server refused the user name or the password."
          : "The server asks for a user name and a password.",
      ];
    case 164: {
      const setting = SETTING.exec(words)?.[1];
      if (setting === "query_mode") {
        return ["permission", `${NEW_ROWS} ${run?.mayChange === false ? OTHER_USER : TURN_OFF}`];
      }
      if (setting !== undefined) {
        return ["permission", `A read-only connection cannot change the setting ${setting}. Leave it out.`];
      }
      return ["permission", "The server refuses this on a read-only connection."];
    }
    case 159:
      return ["timeout", overTime(words, run)];
    case 394:
      return ["cancelled", "Somebody stopped the statement on the server."];
    case 113:
      return ["query", NO_SESSION];
    default:
      return undefined;
  }
}

/** The place of a syntax error in the text that was sent, from 1, in bytes. */
const placeOf = (words: string): number | undefined => {
  const place = /\bfailed at position (\d{1,9})\b/.exec(words.slice(0, 1_000))?.[1];
  return place === undefined ? undefined : Number(place);
};

/** The failure an error of the server is thrown as, whether it came alone or behind rows. */
export function failureOf(error: ServerError, context: RefusalContext): TimeplusError {
  const { code, words } = error;
  const facts: FailureFacts = { code, ...(code === 159 && WAITING.test(words) ? { waited: true } : {}) };
  const sentence = known(error, context);
  if (sentence !== undefined) return new TimeplusError(...sentence, facts);
  const quoted = asSentence(quotedText(code === 62 ? withoutChoices(words) : words, context.secretForms));
  if (BELOW.has(code)) return new TimeplusError("database", quoted, { ...facts, unsettled: true });
  if (code === 497) return new TimeplusError("permission", `This user may not do that: ${quoted}`, facts);
  return new TimeplusError("query", quoted, code === 62 ? { ...facts, at: placeOf(words) } : facts);
}

/** The failure of an answer whose status is no success. */
export function refusalOf(
  { status, text }: { readonly status: number; readonly text: string },
  context: RefusalContext,
): TimeplusError {
  // An error that came before the first bytes were sent may stand in the JSON of an answer without rows.
  const error = errorOf(text) ?? errorOf(exceptionOf(jsonOf(text)) ?? "");
  if (error !== undefined) return failureOf(error, context);
  if (status === 401 || status === 403) {
    return new TimeplusError("permission", `The server, or a proxy in front of it, refuses this with HTTP ${status}.`);
  }
  if (status >= 500) return new TimeplusError("database", "The server failed without a word.", { unsettled: true });
  return new TimeplusError("connection", `The server answered HTTP ${status}. Check Host and Port.`);
}
