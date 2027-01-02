/**
 * What an answer that is no success becomes. A FHIR server says what was wrong in an OperationOutcome, whose text is
 * quoted only without what the connection signs in with and without the values of the editor's text: Studio logs the
 * sentence of an error, and those values are names and numbers of patients.
 */
import { isObject, listOf, memberOf, textOf } from "./answer";
import { asSentence, FhirError, notFhir } from "./errors";
import { FHIR_ROUTES, type FhirRequest } from "./routes";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";
import { withoutValues } from "./values-hidden";

const MAX_ISSUES = 3;
/** The longest text of the server a sentence quotes: one server lists every filter it knows in such a text. */
const MAX_QUOTED = 400;

const SIGN_IN = "The server refused the sign-in. Check Sign-in, User and Password.";
const ISSUED =
  "The server refused a token that was just issued. Check Scopes, and that the token address belongs to this server.";
const GONE = "The server no longer holds the place where this result stopped. Run the search again.";
const BUSY = "The server takes no more requests for now. Try again later.";
const NO_WORD = "it gave no reason";

/** What must not stand in a quoted text. */
export interface Withheld {
  readonly secretForms: readonly string[];
  /** The values of the editor's text. */
  readonly hides: readonly string[];
}

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, { secretForms, hides }: Withheld): string {
  const quoted = withoutValues(serverText(text, secretForms), hides);
  return shownSentence(quoted.length > MAX_QUOTED ? `${quoted.slice(0, MAX_QUOTED)}...` : quoted);
}

/** What the OperationOutcome `body` says, unquoted, or undefined where it is none. */
export function outcomeText(body: unknown): string | undefined {
  if (!isObject(body) || body.resourceType !== "OperationOutcome") return undefined;
  const said = listOf(body, "issue")
    .slice(0, MAX_ISSUES)
    .map((issue) => textOf(issue, "diagnostics") ?? textOf(memberOf(issue, "details"), "text") ?? textOf(issue, "code"))
    .filter((each) => each !== undefined && each.trim() !== "");
  return said.length === 0 ? NO_WORD : said.join(" ");
}

const query = (sentence: string): readonly ["query", string] => ["query", sentence];

/** The kind and the sentence of a refusal; `said` is what the server says of it, as a sentence holds it. */
function worded(
  status: number,
  said: string | undefined,
  { route, kind, id }: FhirRequest,
): readonly [FhirError["kind"], string] {
  const text = asSentence(said ?? NO_WORD);
  const named = `${kind}/${id}`;
  if (status === 401) return ["authentication", SIGN_IN];
  if (status === 403) return ["permission", `This sign-in may not ${FHIR_ROUTES[route].does}.`];
  if (status === 429) return query(BUSY);
  if (route === "page" && (status === 404 || status === 410)) return query(GONE);
  if (route === "record" || route === "history" || route === "version") {
    const what = route === "version" ? "This version" : "This record";
    if (status === 410) return query(`${what} was deleted. GET ${named}/_history shows its versions.`);
    if (status === 404 && route === "version") {
      return query(`No such version of ${named}, or this sign-in may not see it.`);
    }
    if (status === 404) return query(`No record ${named}, or this sign-in may not see it.`);
  }
  if (route === "search" && (status === 400 || status === 404 || status === 422)) {
    return query(`The server refused the search: ${text}`);
  }
  return ["database", `The server answered ${status}: ${text}`];
}

/** The failure a refusal is thrown as; `body` is the answer's JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, request: FhirRequest, withheld: Withheld): FhirError {
  const raw = outcomeText(body);
  const said = raw === undefined ? undefined : quotedText(raw, withheld);
  const isServers = status === 401 || status === 403 || status === 429 || status >= 500;
  if (request.route === "description" && !isServers) return notFhir();
  const [kind, sentence] = worded(status, said, request);
  return new FhirError(kind, sentence, { status, said });
}

/** The failure for a refused token that was asked for just before. */
export const issuedRefused = (): FhirError => new FhirError("authentication", ISSUED);

/** The codes of OAuth2 for a refused request (RFC 6749, 5.2), the one part of such an answer that is read. */
const TOKEN_CODES: readonly unknown[] = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
];

/** The failure for an answer of the token address that is no success. */
export function tokenRefusalOf(status: number, body: unknown): FhirError {
  if (status !== 400 && status !== 401) {
    return new FhirError("connection", `The token address answered ${status}, and no token. Check Token address.`);
  }
  const code = memberOf(body, "error");
  const reason = TOKEN_CODES.includes(code) ? String(code) : "no reason was stated";
  const check = code === "invalid_scope" ? "Scopes" : "User and Password";
  return new FhirError("authentication", `The token address refused the client: ${reason}. Check ${check}.`);
}
