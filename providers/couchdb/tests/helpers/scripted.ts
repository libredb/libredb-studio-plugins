/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import { parseExact, shallow } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { CouchRequest, RouteName } from "../../src/routes";

/** The answer's JSON, or its text where the spelling of a number counts, or a failure. */
type Said = unknown;
type Reply = Said | ((request: CouchRequest) => Said | Promise<Said>);

export interface Scripted {
  readonly send: Send;
  readonly requests: CouchRequest[];
  /** The bodies of the requests so far, parsed. */
  bodies(): unknown[];
}

/** An answer with another status than 200. */
export class Status {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

export function answerOf(said: unknown, status = 200): Answer {
  const text = typeof said === "string" ? said : JSON.stringify(said);
  const readable = shallow(text);
  if (readable === undefined) throw new Error("the answer has too many parts");
  return { status, body: parseExact(readable.text), bytes: Buffer.byteLength(text, "utf8"), cut: readable.cut };
}

export function scripted(replies: Readonly<Partial<Record<RouteName, Reply>>>): Scripted {
  const requests: CouchRequest[] = [];
  return {
    requests,
    bodies: () => requests.map(({ body }) => (body === undefined ? undefined : JSON.parse(body))),
    async send(request) {
      requests.push(request);
      const reply = replies[request.route] ?? refused(404, "not_found", "missing", request);
      const said: unknown = await (typeof reply === "function"
        ? (reply as (of: CouchRequest) => unknown)(request)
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
  reason: string,
  request: CouchRequest = { route: "database", db: "shop" },
) {
  return refusalOf(status, { error, reason }, { request, secretForms: ["never-in-a-text"] });
}

export const NOT_ALLOWED = () => refused(403, "forbidden", "You are not allowed to access this db.");
export const NO_ADMIN = () => refused(401, "unauthorized", "You are not a server admin.", { route: "databases" });
