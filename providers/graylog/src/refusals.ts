/**
 * What an answer that is no success becomes: one with another status than 200, and a search that failed, which is
 * answered with 200 and its errors beside the results. What is known is worded here. Any other word of the server is
 * quoted without the query it repeats, only as `serverText` lets it through; a page of HTML is never quoted.
 */
import { isObject, type JsonObject, objectsOf, parseAnswer } from "./answer";
import { GraylogError, notGraylog } from "./errors";
import { API_PATH, type ApiRequest, routeOf } from "./routes";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The most of a text that is searched for the server's own words. */
const MAX_SEARCHED = 65_536;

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

const WRONG_SIGN_IN =
  "The server refused the user name, the password or the token. Check User and Password, or the token.";
export const NO_STREAM = "This sign-in may read no stream. Ask for a stream to be shared with it.";
const HEADER_LOST = "A gateway in front of Graylog takes out the header X-Requested-By, which Graylog asks for.";
const FORM_REFUSED =
  "Graylog did not take the form of this request. This version may be too new or too old for the provider.";
const OUT_OF_MEMORY =
  "Graylog had no memory left for this request. Ask for fewer messages or a shorter range, and wait some minutes.";
const TOO_LONG = "The query is longer than the server or its gateway takes. Shorten it.";
const ENDED = "The gateway in front of Graylog ended the request at its own time limit. Narrow the range or the query.";
const INCOMPLETE = "Graylog ended this search before it was complete. Narrow the range or the query.";
const NO_REASON = "Graylog ended the search and gave no reason.";

const isPage = ({ contentType, text }: Refused): boolean =>
  text.trimStart().startsWith("<") || /^text\/html\b/i.test(contentType ?? "");

/** The server's `text` as a sentence may quote it: without the query, no longer than one reads, and with no secret. */
function quotable(text: string, { request: { query = "" }, secretForms }: RefusalContext): string {
  const own = query === "" ? text : text.replaceAll(`[${query}]`, "[...]");
  const shown = shownSentence(serverText(own.trim().replace(/\s+/g, " "), secretForms));
  return shown.length > MAX_QUOTED ? `${shown.slice(0, MAX_QUOTED).toWellFormed()}...` : shown;
}

/** The members of a refusal, which the server writes as JSON; none for any other text. */
function membersOf(refused: Refused): JsonObject {
  if (isPage(refused) || refused.text.length > MAX_SEARCHED) return {};
  try {
    const members = parseAnswer(refused.text);
    return isObject(members) ? members : {};
  } catch {
    return {};
  }
}

const STREAM = /^[0-9a-f]{24}$/;

/** What a sign-in lacks the right for. */
function forbidden({ type, streams }: JsonObject, { request }: RefusalContext): string {
  const isStreams = type === "MissingStreamPermission" && Array.isArray(streams);
  if (!isStreams) return `This sign-in may not ${routeOf(request.route).does}.`;
  const ids = (streams as readonly unknown[]).filter((id) => typeof id === "string" && STREAM.test(id));
  if (ids.length === 0) return NO_STREAM;
  return `This sign-in may not read ${ids.length === 1 ? "the stream" : "these streams:"} ${ids.join(", ")}.`;
}

/** The failure an answer with a status other than 200 is thrown as. */
export function refusalOf(refused: Refused, context: RefusalContext): GraylogError {
  const { status, text } = refused;
  const { request, basePath } = context;
  const members = membersOf(refused);
  const message = typeof members.message === "string" ? members.message : isPage(refused) ? "" : text;
  const said = quotable(message, context) || undefined;
  const refusal = (kind: GraylogError["kind"], sentence: string) => new GraylogError(kind, sentence, status);

  if (status === 401) return refusal("authentication", WRONG_SIGN_IN);
  if (status === 403) return refusal("permission", forbidden(members, context));
  if (status === 404) {
    return request.route === "system"
      ? refusal("connection", `Graylog does not answer under ${basePath}${API_PATH}. Check Path prefix.`)
      : refusal("query", `This server does not serve ${routeOf(request.route).path}.`);
  }
  if (status === 413 || status === 414) return refusal("query", TOO_LONG);
  if (status === 429) {
    return refusal("database", `The server takes no more requests now: ${said ?? "it gave no reason."}`);
  }
  if (status === 504) return refusal("timeout", ENDED);
  if (status >= 500) {
    if (text.slice(0, MAX_SEARCHED).includes("OutOfMemoryError")) return refusal("database", OUT_OF_MEMORY);
    return refusal("database", said ?? `The server or its gateway answered HTTP ${status} and gave no reason.`);
  }
  // Each of Graylog's own refusals names its type.
  if (status === 400 && typeof members.type === "string") {
    return refusal("database", message.includes("X-Requested-By") ? HEADER_LOST : FORM_REFUSED);
  }
  // Another server at the address is met by the first request, and its own words would say nothing of that.
  if (request.route === "system") {
    return refusal(
      "connection",
      `The server answered HTTP ${status}, as Graylog does not here. Check Host, Port and Path prefix.`,
    );
  }
  return refusal("connection", `The server answered HTTP ${status}${said === undefined ? "." : `: ${said}`}`);
}

/** What the server writes of a query it could not run, and what it means to the one who wrote it. */
const KNOWN: readonly (readonly [RegExp, (...found: readonly string[]) => string])[] = [
  [
    /Search out of allowed time range limit/,
    () => "Graylog is set to search a shorter range only. Write a shorter one in the first line.",
  ],
  [
    /Failed to parse query/,
    () =>
      "Graylog cannot read this query. A quote, a bracket or an operator may be left over, or it has more parts than the storage takes. A word that begins with * or ? is taken only where Graylog is set to allow it.",
  ],
  [/exceeded the maxClauseCount/, () => "The query has more parts than the storage takes."],
  [
    /all shards failed/,
    () =>
      "The storage could not run this query and gives no reason. A quote, a bracket or an operator may be left over, a word may begin with * or ?, or a figure or a group may be over a field of text.",
  ],
  [
    /Field \[([^\]]{1,200})\] of type \[[^\]]{1,60}\] is not supported for aggregation \[([a-z_]{1,40})\]/,
    (field, figure) => `${figure} needs a field of numbers, and ${field} is text in one of the indices.`,
  ],
  [
    /script_exception/,
    () => "Graylog cannot group by one of these fields: a field of full text, such as message, has no groups.",
  ],
  [
    /too_many_buckets[^]{0,200}?Must be less than or equal to: \[([0-9]{1,9})\]/,
    (most) =>
      `These groups and steps make more than the ${most} rows the storage takes. Take a longer step, a shorter range or fewer groups.`,
  ],
];

/** The failure of a search that was answered with 200, undefined where it succeeded. */
export function failureOf(answer: unknown, context: RefusalContext): GraylogError | undefined {
  const { execution, results } = isObject(answer) ? answer : {};
  if (!isObject(answer) || !isObject(execution) || !isObject(results)) return notGraylog();
  const ofQuery = Object.values(results).flatMap((each) => (isObject(each) ? objectsOf(each.errors) : []));
  const [error] = [...objectsOf(answer.errors), ...ofQuery];
  if (error !== undefined) {
    const { description } = error;
    if (typeof description !== "string" || description === "" || description === "null") {
      return new GraylogError("database", `${NO_REASON}${context.request.askForLess ?? ""}`);
    }
    // The query comes out first: its own words could be read as the server's.
    const searched = description.slice(0, MAX_SEARCHED).replaceAll(`[${context.request.query}]`, "[...]");
    for (const [pattern, sentence] of KNOWN) {
      const found = pattern.exec(searched);
      if (found !== null) return new GraylogError("query", quotable(sentence(...found.slice(1)), context));
    }
    return new GraylogError("query", quotable(description, context));
  }
  const { done, cancelled, completed_exceptionally: broken } = execution;
  if (done !== true || cancelled === true || broken === true) return new GraylogError("database", INCOMPLETE);
  return undefined;
}
