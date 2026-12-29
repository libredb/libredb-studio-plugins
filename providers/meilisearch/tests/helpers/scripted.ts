/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import { parseExact, scan } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { MeilisearchRequest, RouteName } from "../../src/routes";

/** The answer's JSON, or its text where the spelling of a number counts, or a failure. */
type Said = unknown;
type Reply = Said | ((request: MeilisearchRequest) => Said | Promise<Said>);

export interface Scripted {
  readonly send: Send;
  readonly requests: MeilisearchRequest[];
  /** The routes asked for so far, in order. */
  routes(): RouteName[];
  /** The bodies of the requests so far, parsed. */
  bodies(): unknown[];
}

/** An answer as its text, for a value whose JSON is a text. */
class Text {
  constructor(readonly text: string) {}
}

export function answerOf(said: unknown): Answer {
  const text = said instanceof Text ? said.text : typeof said === "string" ? said : JSON.stringify(said);
  const { over, parts } = scan(text);
  if (over !== undefined) throw new Error("the answer is over its bound");
  const bytes = Buffer.byteLength(text, "utf8");
  return { body: parseExact(text), bytes, weight: bytes + parts };
}

export function scripted(replies: Readonly<Partial<Record<RouteName, Reply>>>): Scripted {
  const requests: MeilisearchRequest[] = [];
  return {
    requests,
    routes: () => requests.map(({ route }) => route),
    bodies: () => requests.map(({ body }) => (body === undefined ? undefined : JSON.parse(body))),
    async send(request) {
      requests.push(request);
      const reply = Object.hasOwn(replies, request.route)
        ? replies[request.route]
        : new Error(`nothing answers ${request.route}`);
      const said: unknown = await (typeof reply === "function"
        ? (reply as (of: MeilisearchRequest) => unknown)(request)
        : reply);
      if (said instanceof Error) throw said;
      return answerOf(said);
    },
  };
}

/** The failure the client throws for a refusal of the server. */
export function refused(
  status: number,
  code: string,
  message: string,
  request: MeilisearchRequest = { route: "index", index: "movies" },
) {
  return refusalOf(status, { message, code }, { request, secretForms: ["never-in-a-text"] });
}

export const NOT_ALLOWED = (request?: MeilisearchRequest) =>
  refused(403, "invalid_api_key", "The provided API key is invalid.", request);
export const NO_INDEX = (request?: MeilisearchRequest) =>
  refused(404, "index_not_found", "Index `movies` not found.", request);
