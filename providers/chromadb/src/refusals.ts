/**
 * What an answer that is no success becomes. Chroma says what was wrong in `message`, which is quoted only as
 * `serverText` lets it through; `error` is the name of a class of the server's, and nothing else of the answer is read.
 */
import { memberOf } from "./answer";
import { asSentence, ChromadbError, unsettled } from "./errors";
import { type ChromaRequest, routeOf, shownName } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const SIGN_IN_ASKED = "The server asks for an API key or a password.";
const SIGN_IN_REFUSED = "The server refused the API key or the password.";
const TOO_LARGE = "The request is larger than this server takes.";
const BUSY = "The server takes no more requests at the moment. Run it again later.";
const COLLECTION_GONE = "The collection was removed, or made again under its name, while this ran. Run it again.";

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. A long one is not cut
 * before it is looked through, since the cut may leave a part of the password that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return text.length > MAX_READ_KIB * 1_024 ? TOO_LONG : serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The failure an answer with no success is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(
  status: number,
  body: unknown,
  { request, secretForms }: { readonly request: ChromaRequest; readonly secretForms: readonly string[] },
): ChromadbError {
  const { route, database, collection, id } = request;
  const { writes = false, does } = routeOf(route);
  const message = memberOf(body, "message");
  const words =
    typeof message === "string" && message !== "" ? asSentence(quotedText(message, secretForms)) : undefined;
  const refusal = (kind: ChromadbError["kind"], sentence: string) => new ChromadbError(kind, sentence, status);

  if (status === 401) return refusal("authentication", secretForms.length === 0 ? SIGN_IN_ASKED : SIGN_IN_REFUSED);
  if (status === 403) {
    return refusal("permission", `This sign-in may not ${does}${words === undefined ? "." : `: ${words}`}`);
  }
  if (status === 413) return refusal("query", TOO_LARGE);
  // The server counts a request before it reads it, so one it turns away was not carried out.
  if (status === 429) return refusal("database", writes ? `${BUSY} Nothing was written.` : BUSY);
  if (status === 404 && words !== undefined) {
    if (id !== undefined) return refusal("query", COLLECTION_GONE);
    if (database !== undefined && collection !== undefined) {
      return refusal("query", `The database ${shownName(database)} has no collection named ${shownName(collection)}.`);
    }
    if (route === "database" && database !== undefined) {
      return refusal("query", `This tenant has no database named ${shownName(database)}.`);
    }
  }
  if (status === 501 && words !== undefined) return refusal("query", words);
  if (status >= 500) return unsettled("database", words ?? "The server failed without a word.", writes, status);
  if (words !== undefined && status >= 400) return refusal("query", words);
  return unsettled(
    "connection",
    `The server answered HTTP ${status} without a word of Chroma. Check Host and Port.`,
    writes && status < 400,
    status,
  );
}
