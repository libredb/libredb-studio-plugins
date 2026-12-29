/**
 * What an answer that is no success becomes. Meilisearch says what was wrong in `message`, which is quoted only as
 * `serverText` lets it through, and names the case in `code`; nothing else of the answer is read.
 */
import { memberOf } from "./answer";
import { asSentence, MAY_HAVE_RUN, MeilisearchError, unsettled } from "./errors";
import { type MeilisearchRequest, routeOf } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

const KEY_ASKED = "The server asks for an API key.";
const NOT_KNOWN = "The server does not know this request. It may be older than 1.35, or not Meilisearch.";
const BUSY = "The server has too many searches waiting. Run it again later.";
const NO_WORD = "The server failed without a word.";

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The failure an answer with no success is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(
  status: number,
  body: unknown,
  { request, secretForms }: { readonly request: MeilisearchRequest; readonly secretForms: readonly string[] },
): MeilisearchError {
  const { writes = false, does } = routeOf(request.route);
  const said = memberOf(body, "message");
  const code = memberOf(body, "code");
  const words = typeof said === "string" && said !== "" ? asSentence(quotedText(said, secretForms)) : undefined;
  const refusal = (kind: MeilisearchError["kind"], sentence: string) =>
    new MeilisearchError(kind, sentence, status, words);

  if (status === 401) return refusal("authentication", KEY_ASKED);
  if (status === 403) return refusal("permission", `This key may not ${does}, or it has expired.`);
  if (code === "index_not_found" && request.index !== undefined) {
    return refusal("query", `The index "${request.index}" does not exist.`);
  }
  if (status === 405 || (status === 404 && words === undefined)) return refusal("connection", NOT_KNOWN);
  if (code === "too_many_search_requests") return refusal("database", BUSY);
  if (status >= 500) {
    const sentence = words ?? NO_WORD;
    return refusal("database", writes ? `${sentence} ${MAY_HAVE_RUN}` : sentence);
  }
  if (status >= 400 && words !== undefined) return refusal("query", words);
  return unsettled(
    "connection",
    `The server answered HTTP ${status} without a word of Meilisearch. Check Host and Port.`,
    writes && status < 400,
    status,
  );
}
