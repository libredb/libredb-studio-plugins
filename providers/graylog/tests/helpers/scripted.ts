/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { ApiRequest, RouteName } from "../../src/routes";

type Reply = unknown;

/** The failure the client throws for a refusal of the server. */
export const refused = (status: number, route: RouteName, text = "") =>
  refusalOf({ status, contentType: "application/json", text }, { request: { route }, basePath: "", secretForms: [] });

/** `data` as the client answers it, of `bytes` where a test says how large it is. */
export const answered = (data: unknown, bytes = Buffer.byteLength(JSON.stringify(data) ?? "")): Answer => ({
  data: data === undefined ? undefined : JSON.parse(JSON.stringify(data)),
  bytes,
});

/** What a search was asked for, as the client sends it. */
export interface SearchAsked {
  readonly query: string;
  readonly from: string;
  readonly to: string;
  readonly streams: readonly string[];
  readonly type: Readonly<Record<string, unknown>> & { readonly id: string };
}

export function searchOf({ body }: ApiRequest): SearchAsked {
  const [query] = (body as { queries: readonly never[] }).queries as readonly {
    readonly query: { readonly query_string: string };
    readonly timerange: { readonly from: string; readonly to: string };
    readonly filter?: { readonly filters: readonly { readonly id: string }[] };
    readonly search_types: readonly [SearchAsked["type"]];
  }[];
  if (query === undefined) throw new Error("no query was sent");
  const { from, to } = query.timerange;
  return {
    query: query.query.query_string,
    from,
    to,
    streams: query.filter?.filters.map(({ id }) => id) ?? [],
    type: query.search_types[0],
  };
}

/** The document a search is answered with, whose one search type found `result`. */
export function searchAnswer(request: ApiRequest, result: object): object {
  const { from, to, type } = searchOf(request);
  const found = { id: type.id, type: type.type, effective_timerange: { from, to, type: "absolute" }, ...result };
  return {
    execution: { done: true, cancelled: false, completed_exceptionally: false },
    results: { q: { errors: [], state: "COMPLETED", search_types: { [type.id]: found } } },
  };
}

export const GREEN = { status: "green", shards: { active: 3, initializing: 0, relocating: 0, unassigned: 0 } };
export const RED = { status: "red", shards: { active: 2, initializing: 0, relocating: 0, unassigned: 1 } };

/**
 * Each reply is what the answer holds, an error to throw, or a function that answers one of the two for a request.
 * The storage is whole where a test does not say otherwise.
 */
export function scripted(replies: Readonly<Partial<Record<RouteName, Reply>>>): { send: Send; requests: ApiRequest[] } {
  const requests: ApiRequest[] = [];
  const all: Readonly<Partial<Record<RouteName, Reply>>> = { storage: GREEN, ...replies };
  return {
    requests,
    async send(request) {
      requests.push(request);
      const { route } = request;
      const reply = Object.hasOwn(all, route) ? all[route] : refused(404, route);
      const data: unknown = typeof reply === "function" ? await reply(request) : reply;
      if (data instanceof Error) throw data;
      return answered(data);
    },
  };
}
