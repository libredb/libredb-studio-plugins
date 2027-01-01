/**
 * The closed table of what the package asks: the client takes a route by its name, and nothing else forms a path. Each
 * has its one method and is a read. A search is sent with POST because its request is a body: the address answers it
 * at once and keeps nothing, where the one without `sync` stores what it was sent.
 *
 * No address takes a parameter. A text of the editor goes into the body of a search and nowhere else (search.ts).
 */
interface Route {
  /** The path under the API's own. */
  readonly path: string;
  readonly method: "GET" | "POST";
  /** What a sign-in without the right may not do. */
  readonly does: string;
}

/** The path the server's own API stands under, behind the connection's prefix. */
export const API_PATH = "/api";

export const GRAYLOG_ROUTES = Object.freeze({
  search: { path: "views/search/sync", method: "POST", does: "run this query" },
  streams: { path: "streams", method: "GET", does: "list streams" },
  fields: { path: "views/fields", method: "POST", does: "list the fields of a stream" },
  system: { path: "system", method: "GET", does: "read the server's version" },
  storage: { path: "system/indexer/cluster/health", method: "GET", does: "read the state of the storage" },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof GRAYLOG_ROUTES;

export interface ApiRequest {
  readonly route: RouteName;
  /** What a POST sends, as JSON. */
  readonly body?: Readonly<Record<string, unknown>>;
  /** The query text the body holds, which the server repeats when it refuses one. */
  readonly query?: string;
  /** What makes the answer smaller, as the refusal of one that is too large ends. */
  readonly askForLess?: string;
}

export function routeOf(name: RouteName): Route {
  return GRAYLOG_ROUTES[name];
}

/** The method, the path under the connection's prefix and the text of the body of `request`. */
export function targetOf({ route, body }: ApiRequest): {
  readonly method: Route["method"];
  readonly path: string;
  readonly body?: string;
} {
  const { path, method } = routeOf(route);
  if ((method === "POST") !== (body !== undefined)) throw new Error(`The route ${route} was asked with a wrong body`);
  return { method, path: `${API_PATH}/${path}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
}
