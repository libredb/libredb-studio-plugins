/**
 * What an answer that is no success becomes. CouchDB says what was wrong in two members, `error`, a word, and `reason`,
 * a sentence; both are quoted only as `serverText` lets them through, and nothing else of the answer is read.
 *
 * The status 401 has two meanings: the sign-in is refused, or the user who signed in lacks an administrator's right.
 * The reason tells them apart.
 */
import { memberOf } from "./answer";
import { asSentence, CouchdbError, unsettled } from "./errors";
import { type CouchRequest, routeOf, shownName } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

const SIGN_IN_ASKED = "The server asks for a user name and a password.";
const SIGN_IN_REFUSED = "The server refused the user name or the password.";
const LOCKED =
  "The server has locked this user for a while after wrong passwords. Wait some minutes before the next try.";
export const CONFLICT =
  "The document was not written: it is there already, or it was changed since the _rev that was sent. Read it again and send the _rev it has now.";
const TOO_LARGE = "The document is larger than this server takes.";
const NO_DATABASE = "Database does not exist.";

/** A server's text as a sentence quotes it, or undefined for none. */
export function quoted(text: unknown, secretForms: readonly string[]): string | undefined {
  return typeof text === "string" && text !== "" ? serverText(text, secretForms).slice(0, MAX_QUOTED) : undefined;
}

/** The words of an error, whose reason alone says it where there is one. */
export function wordsOf(body: unknown, secretForms: readonly string[]): string | undefined {
  const [error, reason] = [memberOf(body, "error"), memberOf(body, "reason")].map((text) => quoted(text, secretForms));
  if (error === undefined || reason === undefined) return reason ?? error;
  return `${error}: ${reason}`;
}

function unauthorized(reason: unknown, request: CouchRequest): "asked" | "refused" | "forbidden" {
  if (reason === "Authentication required.") return "asked";
  const signsIn = request.route === "session" || typeof reason !== "string";
  return signsIn || reason === "Name or password is incorrect." ? "refused" : "forbidden";
}

/** The failure an answer with no success is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(
  status: number,
  body: unknown,
  { request, secretForms }: { readonly request: CouchRequest; readonly secretForms: readonly string[] },
): CouchdbError {
  const { writes = false, does } = routeOf(request.route);
  const reason = memberOf(body, "reason");
  const words = wordsOf(body, secretForms);
  const refusal = (kind: CouchdbError["kind"], sentence: string) => new CouchdbError(kind, sentence, status);
  const forbidden = () => {
    const said = quoted(reason, secretForms);
    return refusal(
      "permission",
      said === undefined ? `This user may not ${does}.` : `This user may not ${does}: ${asSentence(said)}`,
    );
  };

  if (status === 401) {
    const meaning = unauthorized(reason, request);
    if (meaning === "forbidden") return forbidden();
    const asked = meaning === "asked" || secretForms.length === 0;
    return refusal("authentication", asked ? SIGN_IN_ASKED : SIGN_IN_REFUSED);
  }
  if (status === 403) {
    const locked = request.route === "session" && typeof reason === "string" && reason.includes("locked");
    return locked ? refusal("authentication", LOCKED) : forbidden();
  }
  if (status === 404 && reason === NO_DATABASE && request.db !== undefined) {
    return refusal("query", `This server has no database named ${shownName(request.db)}.`);
  }
  if (status === 404 && request.design !== undefined && request.view !== undefined) {
    return refusal(
      "query",
      `This database has no design document ${shownName(request.design)}, or it has no view ${shownName(request.view)}.`,
    );
  }
  if (status === 409) return refusal("query", CONFLICT);
  if (status === 413) return refusal("query", TOO_LARGE);
  if (status >= 500) return unsettled("database", words ?? "The server failed without a word.", writes, status);
  if (words === undefined) return unsettled("connection", `The server answered HTTP ${status}.`, writes, status);
  return refusal("query", asSentence(words));
}
