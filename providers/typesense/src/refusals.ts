/**
 * What an answer that is no success becomes, be it an answer of its own or the one of a search inside an answer.
 * Typesense says what was wrong in one text, which is quoted only as `serverText` lets it through, and nothing else of
 * the answer is read. The code of a search's answer is that of HTTP.
 */
import { asSentence, TypesenseError } from "./errors";
import { routeOf, shownName, type TypesenseRequest } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

const NOT_KNOWN = "The server does not know this request. It may be older than 29.1, or not Typesense.";
const STOPPED = "The server stopped this search after its time and has no row. Narrow it, or raise search_cutoff_ms.";
const BUSY = "The server takes no more requests from this key or address for now. Run it again later.";
const NO_WORD = "The server failed without a word.";
const NOT_READY =
  "This node is not ready: it is starting, or it has lost or fallen behind its cluster. Try again, or connect to another node.";
const OTHER_MODEL =
  "This search would send its text to the model of another service, so it was not run. Search fields without such a model, or write the numbers in vector_query.";

/** What the server says of a search that needs the model of another service, as the package asks for it. */
const NEEDS_OTHER_MODEL = /^(?:`remote_embedding_num_tries` must be greater|Prefix search is not supported for remote)/;
/** The most hits of one search, which a server may be started with a number of its own for. */
const PAGE_TOO_LARGE = /^Only upto (\d{1,9}) hits can be fetched per page/;

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The failure a refusal is thrown as; `said` is the server's text, or undefined for none. */
export function refusalOf(
  status: number,
  said: unknown,
  { request, secretForms }: { readonly request: TypesenseRequest; readonly secretForms: readonly string[] },
): TypesenseError {
  const { action, does } = routeOf(request.route);
  const raw = typeof said === "string" ? said : "";
  const words = raw === "" ? undefined : asSentence(quotedText(raw, secretForms));

  if (status === 401) {
    const needs = action === undefined ? "" : `: that needs the action ${action}`;
    return new TypesenseError("permission", `This key may not ${does}${needs}. It may also have expired.`);
  }
  if (status === 404 && raw === "Not Found") return new TypesenseError("connection", NOT_KNOWN, { is: "no-route" });
  if (status === 404 && /^Collection not found/i.test(raw) && request.name !== undefined) {
    const sentence = `The collection ${shownName(request.name)} does not exist.`;
    return new TypesenseError("query", sentence, { is: "no-object" });
  }
  if (status === 408) return new TypesenseError("timeout", STOPPED);
  if (status === 429) return new TypesenseError("database", BUSY);
  if (status === 503 && (request.route === "health" || /^Not Ready/i.test(raw))) {
    return new TypesenseError("database", NOT_READY);
  }
  if (status >= 500) return new TypesenseError("database", words ?? NO_WORD);
  if (NEEDS_OTHER_MODEL.test(raw)) return new TypesenseError("query", OTHER_MODEL);
  if (words !== undefined && status >= 400) {
    const most = PAGE_TOO_LARGE.exec(raw)?.[1];
    return new TypesenseError(
      "query",
      words,
      status === 422 && most !== undefined ? { is: "page-too-large", most: Number(most) } : undefined,
    );
  }
  return new TypesenseError(
    "connection",
    `The server answered HTTP ${status} without a word of Typesense. Check Host and Port.`,
  );
}
