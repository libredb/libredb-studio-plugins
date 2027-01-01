/**
 * What an answer that is no success becomes. The server words its refusals in plain text, or as JSON where its answer
 * would be JSON, and those words are quoted, only as `serverText` lets them through; a gateway in front of it answers
 * with a page of HTML, which is never quoted.
 */
import { type RefusalFacts, VictoriaLogsError } from "./errors";
import { API_PATH, type ApiRequest, routeOf } from "./routes";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The most of a text that is searched for the server's own words. */
const MAX_SEARCHED = 65_536;
/** A longer text repeats the query in its middle, and the reason stands at one of its ends, so those are quoted. */
const MAX_WHOLE = 600;
const HEAD = 200;
const TAIL = 380;
/** The place the server stopped reading a query at, where it repeats the rest of it behind. */
const STOPPED = /; context: \[[^\n]{0,60}\](?=; tail: \[)/;

export interface RefusalContext {
  readonly request: ApiRequest;
  /** The path in front of the API's own as the connection holds it. */
  readonly basePath: string;
  readonly secretForms: readonly string[];
}

export interface Refused {
  readonly status: number;
  readonly contentType: string | null;
  readonly text: string;
}

const UNKNOWN_PATH = /^unsupported path requested/;
const QUERY_TOO_LONG = /^[^\n]{0,40}arg length cannot exceed -search\.maxQueryLen=([0-9]{1,12}) bytes/;
const RANGE_TOO_LONG = /^too big time range selected/;
const NOT_EXECUTED = /^cannot (?:execute|calculate)/;
const OUT_OF_MEMORY = "not enough memory: the running queries may use up to";
/** The same as 1.40 says it, at the end of its words, or of those of a storage node it repeats. */
const MORE_MEMORY = /it requires more than [0-9.]{1,20}[KMGT]?B of memory(?=(?:\\n"?)?\s*$)/;
const NO_STATS = "missing `| stats";
/** Words that go on with the address of the node, which is of the server's own network. */
const NO_STORAGE = /\bstorage node\b/;
/** What tells so without a status of its own, as 1.40 does for a table over time. */
const NOT_CONNECTED = /\]: cannot connect to storage node at "/;
const OUT_OF_TIME = /^the request couldn't be executed in/;
const NOT_STARTED = /^couldn't start executing the request/;

const ASKS_SIGN_IN = "The server asks for a sign-in: write User and Password, or a token alone.";
const WRONG_SIGN_IN = "The server refused the user name, the password or the token.";
const TOO_LONG_A_REQUEST = "The query is longer than the server or its gateway takes. Shorten it.";
const ENDED = "The server ended the query at its own time limit. Narrow the range or the query.";
const BUSY = "The server is busy with other queries and did not start this one. Run it again later.";
const STORAGE_GONE = "Part of the server's storage does not answer, so the server refuses the query.";
const STATS_MISSING =
  "step asks for a table over time, and this query has no | stats at its end. Add one, or take step out.";

function shortened(text: string): string {
  if (text.length <= MAX_WHOLE) return text;
  const stopped = STOPPED.exec(text);
  const end = stopped === null ? text.length : stopped.index + stopped[0].length;
  if (end <= HEAD + TAIL) return text.slice(0, end);
  return `${text.slice(0, HEAD).toWellFormed()} ... ${text.slice(end - TAIL, end).toWellFormed()}`;
}

/** `text` up to its first `;`, behind which the server lists what could be tried. */
const firstPart = (text: string): string => shortened(text.split(";", 1)[0] as string);

/** The text of a refusal: the member `error` of one in JSON, and any other as it is. */
function wordsOf(text: string): string {
  if (!text.startsWith("{") || text.length > MAX_SEARCHED) return text;
  try {
    const { error } = JSON.parse(text) as { readonly error?: unknown };
    return typeof error === "string" ? error : text;
  } catch {
    return text;
  }
}

/** The server's words on one line as a sentence may quote them, or undefined for none, and for a page of HTML. */
function quotable(words: string, contentType: string | null, secretForms: readonly string[]): string | undefined {
  const written = words.trim();
  if (written === "" || written.startsWith("<") || /^text\/html\b/i.test(contentType ?? "")) return undefined;
  return shownSentence(serverText(written, secretForms).replace(/[\t\r\n]+/g, " "));
}

/** The failure an answer with a status other than 200 is thrown as. */
export function refusalOf(refused: Refused, { request, basePath, secretForms }: RefusalContext): VictoriaLogsError {
  const { status, contentType } = refused;
  const { route, answers } = request;
  const words = wordsOf(refused.text);
  const searched = words.slice(0, MAX_SEARCHED).trimStart();
  const whole = quotable(words, contentType, secretForms);
  const said = whole === undefined ? undefined : shortened(whole);
  const refusal = (kind: VictoriaLogsError["kind"], sentence: string, facts: RefusalFacts = {}) =>
    new VictoriaLogsError(kind, sentence, { status, ...facts });
  const notUnderPrefix = `VictoriaLogs does not answer under ${basePath}${API_PATH}. Check Path prefix.`;

  if (status === 401) {
    return refusal("authentication", secretForms.length === 0 ? ASKS_SIGN_IN : WRONG_SIGN_IN);
  }
  if (status === 403) return refusal("permission", `This sign-in may not ${routeOf(route).does}.`);
  if (status === 404 || UNKNOWN_PATH.test(searched)) {
    const facts = status === 404 ? {} : { unknownPath: true as const };
    return route === "fields"
      ? refusal("connection", notUnderPrefix, facts)
      : refusal("query", `This server does not serve ${routeOf(route).path}.`, facts);
  }
  if (status === 413 || status === 414 || status === 431) return refusal("query", TOO_LONG_A_REQUEST);
  if (status === 429) {
    return refusal("database", `The server takes no more requests now: ${said ?? "it gave no reason."}`);
  }
  const more = MORE_MEMORY.exec(searched)?.[0];
  if (NOT_EXECUTED.test(searched) && (searched.includes(OUT_OF_MEMORY) || more !== undefined)) {
    const less =
      answers === "lines" ? "Read fewer lines with limit, or a shorter range." : "Narrow the range or the query.";
    const at = whole?.lastIndexOf(OUT_OF_MEMORY) ?? -1;
    const quoted = at === -1 ? "The server has not enough memory for this query" : firstPart(whole?.slice(at) ?? "");
    const reason = more === undefined ? quoted : `The server cannot run this query: ${more}`;
    return refusal("query", `${reason}. ${less}`, { outOfMemory: true });
  }
  if (status === 502 ? NO_STORAGE.test(searched) : NOT_EXECUTED.test(searched) && NOT_CONNECTED.test(searched)) {
    return refusal("database", STORAGE_GONE, { storageGone: true });
  }
  if (status === 499 || status === 504 || OUT_OF_TIME.test(searched)) return refusal("timeout", ENDED);
  if (status >= 500) {
    if (NOT_STARTED.test(searched)) return refusal("database", BUSY);
    return refusal("database", said ?? `The server or its gateway answered HTTP ${status} and gave no reason.`);
  }
  if (said === undefined) return refusal("connection", `The server answered HTTP ${status}.`);
  const most = QUERY_TOO_LONG.exec(searched)?.[1];
  if (most !== undefined) {
    const bytes = Number(most).toLocaleString("en-US");
    return refusal("query", `The query is longer than the ${bytes} bytes this server takes. Shorten it.`);
  }
  if (route === "steps" && searched.startsWith(NO_STATS)) return refusal("query", STATS_MISSING);
  if (RANGE_TOO_LONG.test(searched)) {
    const reason = firstPart(whole ?? "");
    const states = route === "query" || route === "steps" || route === "timeRange";
    return refusal("query", states ? `${reason}. Write a shorter range in the first line.` : `${reason}.`);
  }
  return refusal("query", said);
}
