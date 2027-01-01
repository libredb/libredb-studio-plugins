/**
 * The closed table of what the package asks: the client takes a route by its name, and nothing else forms a path. Each
 * is a read below `/select/`, which is also what a gateway for readers lets through.
 *
 * All but one are sent with POST and a form: the text of a query may hold more than an address can carry, and a form
 * keeps it out of a gateway's log. A text of the editor is the value of `query` and nothing else, since the fields are
 * encoded one by one, and no name stands in a path.
 */
interface Route {
  /** The path under the API's own. */
  readonly path: string;
  readonly method: "GET" | "POST";
  /** The names of the parameters a request may carry, beside those every request of its kind does. */
  readonly takes: readonly string[];
  /** Whether it reads logs: then a part of the storage is no answer, and the server stops with the package. */
  readonly reads?: true;
  /** What a sign-in without the right may not do. */
  readonly does: string;
}

/** The path the server's reading API stands under, behind the connection's prefix. */
export const API_PATH = "/select";

export const VICTORIALOGS_ROUTES = Object.freeze({
  query: {
    path: "logsql/query",
    method: "POST",
    takes: ["query", "start", "end", "time"],
    reads: true,
    does: "run this query",
  },
  steps: {
    path: "logsql/stats_query_range",
    method: "POST",
    takes: ["query", "start", "end", "step", "extra_filters"],
    reads: true,
    does: "run this query",
  },
  timeRange: {
    path: "logsql/query_time_range",
    method: "POST",
    takes: ["query"],
    does: "ask for the range of a query",
  },
  fields: {
    path: "logsql/stream_field_names",
    method: "POST",
    takes: ["query", "start", "end"],
    reads: true,
    does: "list stream fields",
  },
  values: {
    path: "logsql/stream_field_values",
    method: "POST",
    takes: ["query", "start", "end", "field", "limit"],
    reads: true,
    does: "list the values of a stream field",
  },
  lineFields: {
    path: "logsql/field_names",
    method: "POST",
    takes: ["query", "start", "end"],
    reads: true,
    does: "list the fields of lines",
  },
  streams: {
    path: "logsql/streams",
    method: "POST",
    takes: ["query", "start", "end", "limit"],
    reads: true,
    does: "list streams",
  },
  buildInfo: { path: "buildinfo", method: "GET", takes: [], does: "read the server's version" },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof VICTORIALOGS_ROUTES;

export interface ApiRequest {
  readonly route: RouteName;
  readonly params?: Readonly<Record<string, string>>;
  /** What a query answers, for the words of one whose answer is too large. */
  readonly answers?: "lines" | "rows";
}

export function routeOf(name: RouteName): Route {
  return VICTORIALOGS_ROUTES[name];
}

/** How much longer than the package the server may take, so that the package's own time is the one that ends a request. */
const SPARE_MS = 1_000;

export interface Target {
  readonly method: Route["method"];
  /** The path under the connection's prefix. */
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
}

/** Where `request` goes and with what, for a request that has `timeoutMs`. */
export function targetOf({ route, params = {} }: ApiRequest, timeoutMs: number): Target {
  const { path, method, takes, reads = false } = routeOf(route);
  for (const name of Object.keys(params)) {
    if (!takes.includes(name)) throw new Error(`The route ${route} takes no parameter ${name}`);
  }
  const bounds = { timeout: `${Math.ceil(timeoutMs) + SPARE_MS}ms`, allow_partial_response: "0" };
  return { method, path: `${API_PATH}/${path}`, params: { ...params, ...(reads ? bounds : {}) } };
}
