/**
 * What an answer that is no success becomes. The sign-in and a missing permission are answered as HTML pages, and
 * everything else as JSON whose `error.msg` says what was wrong; that one member is quoted, only as `serverText` lets it
 * through. The names of classes in front of it are cut, and a message Java wrote about the server's own code is replaced.
 * The answer's stack trace is never read.
 */
import { asSentence, SolrError, unsettled } from "./errors";
import { routeOf, type SolrRequest } from "./routes";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly request: SolrRequest;
  /** The path prefix as the connection holds it. */
  readonly basePath: string;
  readonly secretForms: readonly string[];
}

const membersOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : {};

/** The names of Java classes the server writes in front of some messages. */
const CLASS_NAMES = /^(?:(?:[a-z]\w*\.)+[A-Z][\w$]*(?:Exception|Error): )+/;
/** What Java itself says of a fault in the server's code: a cast that failed, or a value that was not there. */
const JAVA_FAULT =
  /\bclass \S+ cannot be cast to class \S|\bCannot (?:invoke|read|load|store|assign|enter|throw)\b[^\n]* because (?:the return value of )?"[^"\n]*" is null/;
const FAULT = "The server failed inside its own code on this request, and gave no reason to act on.";
/** What follows a syntax error: every token the parser would have taken, one to a line. */
const EXPECTED = "\nWas expecting";

/** What the server says of the refusal: its message, or those of the documents an update refused. */
function messageOf(body: unknown): string | undefined {
  const { msg, details } = membersOf(membersOf(body).error);
  if (typeof msg === "string" && msg !== "") return msg;
  if (!Array.isArray(details)) return undefined;
  const messages = details
    .flatMap((detail) => membersOf(detail).errorMessages)
    .filter((message) => typeof message === "string");
  return messages.length === 0 ? undefined : messages.join(" ").trim();
}

/** A message as a sentence quotes it: `text` is whole and holds no form of the secret. */
function quoted(text: string): string {
  if (JAVA_FAULT.test(text)) return FAULT;
  return (text.replace(CLASS_NAMES, "").split(EXPECTED, 1)[0] ?? "").slice(0, MAX_QUOTED);
}

/** The failure an answer with a status other than 200 is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): SolrError {
  const { request, basePath, secretForms } = context;
  const { writes = false, path, does } = routeOf(request.route);
  const sent = messageOf(body);
  const message = sent === undefined ? undefined : quoted(serverText(sent, secretForms));
  const refusal = (kind: SolrError["kind"], sentence: string) => new SolrError(kind, sentence, status);

  if (status === 401) {
    return refusal(
      "authentication",
      secretForms.length === 0
        ? "The server asks for a user name and a password."
        : "The server refused the sign-in. Check User and Password; this connection offers Basic sign-in alone.",
    );
  }
  if (status === 403) return refusal("permission", message ?? `This user may not ${does}.`);
  if (status === 404) {
    return request.name === undefined
      ? refusal("connection", `Solr does not answer under ${basePath}. Check Path prefix.`)
      : refusal(
          "query",
          `This server has no collection, alias or core named ${request.name}, or it does not serve ${path}.`,
        );
  }
  if (status === 409) {
    return refusal("query", `The document was changed or is not there: ${message ?? "the server gave no reason."}`);
  }
  if (status >= 500) {
    return unsettled("database", message ?? "The server failed without a word.", writes, status);
  }
  if (message === undefined) return unsettled("connection", `The server answered HTTP ${status}.`, writes, status);
  return refusal("query", asSentence(message));
}
