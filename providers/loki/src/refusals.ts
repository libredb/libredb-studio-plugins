/**
 * What an answer that is no success becomes. The server words its refusals in plain text, a line or a few, and those
 * words are quoted, only as `serverText` lets them through; a gateway in front of it answers with a page of HTML, which
 * is never quoted.
 */
import { LokiError, type RefusalFacts } from "./errors";
import { API_PATH, type RouteName, routeOf } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The most of a text that is searched for the server's own words, which stand at its start or in a short text. */
const MAX_SEARCHED = 65_536;

export interface RefusalContext {
  readonly route: RouteName;
  /** The path in front of the API's own as the connection holds it. */
  readonly basePath: string;
  readonly secretForms: readonly string[];
}

export interface Refused {
  readonly status: number;
  readonly contentType: string | null;
  readonly text: string;
}

const ENTRY_LIMIT =
  /^max entries limit per query exceeded, limit > max_entries_limit(?:_per_query)? \([0-9]{1,15} > ([0-9]{1,15})\)/;
const PART_TOO_LARGE = /^rpc error: code = ResourceExhausted [^\n]{0,200}message larger than max/;
const RANGE_TOO_LONG = /^the query time range exceeds the limit \(/;
const NO_TENANT = /^no org id\b/;
const OUT_OF_TIME = /\bcontext deadline exceeded\b/;

const ASKS_TENANT = "This server asks for a tenant: write it in Tenant.";
const ASKS_SIGN_IN = "The server asks for a sign-in: write User and Password, or a token alone.";
const WRONG_SIGN_IN = "The server refused the user name, the password or the token.";
const TOO_LONG_AN_ADDRESS = "The query makes an address longer than the server or its gateway takes. Shorten it.";
const ENDED = "The server ended the query at its own time limit. Narrow the range or the labels.";

/** The server's words as a sentence may quote them, or undefined for none, and for a page of HTML. */
function quotable({ contentType, text }: Refused, secretForms: readonly string[]): string | undefined {
  const written = text.trim();
  if (written === "" || written.startsWith("<") || /^text\/html\b/i.test(contentType ?? "")) return undefined;
  const shown = serverText(written, secretForms);
  return shown.length > MAX_QUOTED ? `${shown.slice(0, MAX_QUOTED).toWellFormed()}...` : shown;
}

/** The failure an answer with a status other than 200 is thrown as. */
export function refusalOf(refused: Refused, { route, basePath, secretForms }: RefusalContext): LokiError {
  const { status } = refused;
  const searched = refused.text.slice(0, MAX_SEARCHED);
  const said = quotable(refused, secretForms);
  const refusal = (kind: LokiError["kind"], sentence: string, facts: RefusalFacts = {}) =>
    new LokiError(kind, sentence, { status, ...facts });

  if (status === 401) {
    if (NO_TENANT.test(searched)) return refusal("authentication", ASKS_TENANT);
    return refusal("authentication", secretForms.length === 0 ? ASKS_SIGN_IN : WRONG_SIGN_IN);
  }
  if (status === 403) return refusal("permission", `This sign-in may not ${routeOf(route).does}.`);
  if (status === 404) {
    return route === "labels"
      ? refusal("connection", `Loki does not answer under ${basePath}${API_PATH}. Check Path prefix.`)
      : refusal("query", `This server does not serve ${routeOf(route).path}.`);
  }
  if (status === 414 || status === 431) return refusal("query", TOO_LONG_AN_ADDRESS);
  if (status === 429) {
    return refusal("database", `The server takes no more requests now: ${said ?? "it gave no reason."}`);
  }
  if (status === 499 || status === 504 || OUT_OF_TIME.test(searched)) return refusal("timeout", ENDED);
  if (status >= 500) {
    const partTooLarge = PART_TOO_LARGE.test(searched) ? { partTooLarge: true as const } : {};
    return refusal(
      "database",
      said ?? `The server or its gateway answered HTTP ${status} and gave no reason.`,
      partTooLarge,
    );
  }
  if (said === undefined) return refusal("connection", `The server answered HTTP ${status}.`);
  if (status !== 400) return refusal("query", said);
  if (RANGE_TOO_LONG.test(searched) && route === "queryRange") {
    return refusal("query", `${said}. Write a shorter range in the first line.`);
  }
  const entryLimit = ENTRY_LIMIT.exec(searched)?.[1];
  return refusal("query", said, entryLimit === undefined ? {} : { entryLimit: Number(entryLimit) });
}
