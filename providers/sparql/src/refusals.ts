/**
 * What an answer that is no success becomes. Each server words its refusals in its own way, in plain text or in JSON,
 * and some repeat the query behind the reason, which is left out. A gateway in front answers with a page of HTML, which
 * is never quoted.
 */
import { SparqlError } from "./errors";
import { quotedWords } from "./server-text";

export interface Refused {
  readonly status: number;
  readonly contentType: string | null;
  /** The beginning of its text, which may be all of it. */
  readonly text: string;
}

export interface RefusalContext {
  /** Empty where the connection signs in with nothing. */
  readonly secretForms: readonly string[];
}

const ASKS_SIGN_IN = "The server asks for a sign-in: write User and Password, or a token alone.";
/** The transport hands no header over that says how a server signs in, so both reasons are named. */
const WRONG_SIGN_IN =
  "The server refused the user name, the password or the token, or it asks for HTTP Digest, which this provider does not speak.";
const MAY_NOT = "This sign-in may not run the query";
const NO_QUERY_HERE =
  "The address does not take a query. Check Query path: it is the path of the query endpoint, such as /ds/query.";
const NO_REASON = "The server refused the query and gave no reason.";
const OWN_TIME_LIMIT =
  "The server ended the query at its own time limit. Narrow the query, or raise timeout= in Query path.";
const TOO_LONG = "The query is longer than the server or its gateway takes.";
const TOO_MANY = "The server takes no more requests now";

const WRONG_ADDRESS: ReadonlySet<number> = new Set([404, 405, 406, 415]);
const ASKS_FOR_UPDATE = /No 'update=' parameter|parameter update must be set/;
/** What a status says together with a text of it, where the status alone may have another reason. */
const OUT_OF_TIME: Readonly<Record<number, RegExp>> = {
  408: /^/,
  429: /timed out/i,
  500: /S1TAT|The iteration has been closed/,
  503: /Query timed out|took too long/,
  504: /^/,
};

const EXCEPTION = /^\s*\{\s*"exception"\s*:\s*("[^"\\]*(?:\\.[^"\\]*)*")/;

/** The server's reason as it wrote it: undefined for none, and for a page. */
function reasonOf(text: string, contentType: string | null): string | undefined {
  if (/^text\/html\b/i.test(contentType ?? "") || /^\s*</.test(text)) return undefined;
  // The query stands behind it, and the text may be cut off in that.
  const exception = EXCEPTION.exec(text)?.[1];
  if (exception !== undefined) {
    try {
      return JSON.parse(exception) as string;
    } catch {
      return undefined;
    }
  }
  const [reason = ""] = text.split(/\bSPARQL query:/, 1);
  return reason.replace(/^\s*(?:MALFORMED QUERY: |Parse error: )/, "");
}

/** The failure an answer with a status other than 200 and 206 is thrown as. */
export function refusalOf({ status, contentType, text }: Refused, { secretForms }: RefusalContext): SparqlError {
  const reason = reasonOf(text, contentType);
  const said = reason === undefined ? undefined : quotedWords(reason, secretForms);
  const sentence = said === undefined ? undefined : said.replace(/\.$/, "");

  if (status === 401) {
    return new SparqlError("authentication", secretForms.length === 0 ? ASKS_SIGN_IN : WRONG_SIGN_IN);
  }
  if (status === 403) {
    return new SparqlError("permission", sentence === undefined ? `${MAY_NOT}.` : `${MAY_NOT}: ${sentence}.`);
  }
  if (status === 404 && sentence !== undefined && text.includes("Unknown repository")) {
    return new SparqlError("connection", `The server has no such repository: ${sentence}. Check Query path.`);
  }
  if (WRONG_ADDRESS.has(status) || (status === 400 && ASKS_FOR_UPDATE.test(text))) {
    return new SparqlError("connection", NO_QUERY_HERE);
  }
  if (status === 400) return new SparqlError("query", said ?? NO_REASON);
  if (OUT_OF_TIME[status]?.test(text) === true) return new SparqlError("timeout", OWN_TIME_LIMIT);
  if (status === 413 || status === 414 || status === 431) return new SparqlError("query", TOO_LONG);
  if (status === 429) {
    return new SparqlError(
      "database",
      said === undefined ? `${TOO_MANY}. Run the query again later.` : `${TOO_MANY}: ${said}`,
    );
  }
  if (status >= 500) {
    return new SparqlError("database", said ?? `The server or its gateway answered HTTP ${status} and gave no reason.`);
  }
  return new SparqlError("connection", `The server answered HTTP ${status}.`);
}
