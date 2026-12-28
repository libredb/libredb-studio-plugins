/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import { parseExact, scan } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { ChromaRequest, RouteName } from "../../src/routes";
import { ID } from "./fake-server";

/** The answer's JSON, or its text where the spelling of a number counts, or a failure. */
type Said = unknown;
type Reply = Said | ((request: ChromaRequest) => Said | Promise<Said>);

export interface Scripted {
  readonly send: Send;
  readonly requests: ChromaRequest[];
  /** The routes asked for so far, in order. */
  routes(): RouteName[];
  /** The bodies of the requests so far, parsed. */
  bodies(): unknown[];
}

/** An answer as its text, for a value whose JSON is a text. */
class Text {
  constructor(readonly text: string) {}
}

/** An answer with another status than 200. */
export class Status {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

export function answerOf(said: unknown, status = 200): Answer {
  const text = said instanceof Text ? said.text : typeof said === "string" ? said : JSON.stringify(said);
  const { over, parts } = scan(text);
  if (over !== undefined) throw new Error("the answer is over its bound");
  const bytes = Buffer.byteLength(text, "utf8");
  return { status, body: parseExact(text), bytes, weight: bytes + parts };
}

/** Every collection is there under one id unless a test says otherwise. */
export function scripted(replies: Readonly<Partial<Record<RouteName, Reply>>>): Scripted {
  const requests: ChromaRequest[] = [];
  const all: Readonly<Partial<Record<RouteName, Reply>>> = { collection: { id: ID, name: "docs" }, ...replies };
  return {
    requests,
    routes: () => requests.map(({ route }) => route),
    bodies: () => requests.map(({ body }) => (body === undefined ? undefined : JSON.parse(body))),
    async send(request) {
      requests.push(request);
      const reply = Object.hasOwn(all, request.route)
        ? all[request.route]
        : refused(404, "NotFoundError", "missing", request);
      const said: unknown = await (typeof reply === "function"
        ? (reply as (of: ChromaRequest) => unknown)(request)
        : reply);
      if (said instanceof Error) throw said;
      return said instanceof Status ? answerOf(said.body, said.status) : answerOf(said);
    },
  };
}

/** The failure the client throws for a refusal of the server. */
export function refused(
  status: number,
  error: string,
  message: string,
  request: ChromaRequest = { route: "database", database: "shop" },
) {
  return refusalOf(status, { error, message }, { request, secretForms: ["never-in-a-text"] });
}

export const NOT_ALLOWED = () => refused(403, "AuthError", "Forbidden");
