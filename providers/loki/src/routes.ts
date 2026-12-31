/**
 * The closed table of what the package asks: the client takes a route by its name, and nothing else forms a path. Each
 * is a read, and there is one method, GET, so the table states none. It is also the one a gateway for readers lets
 * through.
 *
 * A text of the editor is the value of `query` and nothing else: the parameters are encoded one by one, and the only
 * name in a path is held to the form of a label.
 */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  /** The path under the API's own; `{name}` is where the name of a label stands. */
  readonly path: string;
  /** The names of the parameters a request may carry. */
  readonly takes: readonly string[];
  /** Whether the answer has no envelope around it. */
  readonly bare?: true;
  /** What a sign-in without the right may not do. */
  readonly does: string;
}

/** The path the server's own API stands under, behind the connection's prefix. */
export const API_PATH = "/loki/api/v1";

export const LOKI_ROUTES = Object.freeze({
  queryRange: {
    path: "query_range",
    takes: ["query", "start", "end", "limit", "direction", "step"],
    does: "run this query",
  },
  query: { path: "query", takes: ["query", "time"], does: "run this query" },
  labels: { path: "labels", takes: ["start", "end", "query"], does: "list labels" },
  labelValues: { path: "label/{name}/values", takes: ["start", "end"], does: "list the values of a label" },
  series: { path: "series", takes: ["match[]", "start", "end"], does: "list streams" },
  detectedFields: {
    path: "detected_fields",
    takes: ["query", "start", "end"],
    bare: true,
    does: "read the fields of lines",
  },
  detectedLabels: { path: "detected_labels", takes: ["start", "end"], bare: true, does: "count the values of labels" },
  buildInfo: { path: "status/buildinfo", takes: [], bare: true, does: "read the server's version" },
  limits: { path: "drilldown-limits", takes: [], bare: true, does: "read the server's limits" },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof LOKI_ROUTES;

export interface ApiRequest {
  readonly route: RouteName;
  /** The name of the label, for the route that has one in its path. */
  readonly label?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export function routeOf(name: RouteName): Route {
  return LOKI_ROUTES[name];
}

/** The names the server takes for a label; it refuses any other at the door, so none is lost here. */
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_NAME_SHOWN = 64;

export function isLabelName(name: string): boolean {
  return LABEL_NAME.test(name);
}

/** `name` where it is a label's, and a refusal before anything is sent where it is not. */
export function labelName(name: string): string {
  if (isLabelName(name)) return name;
  const shown = shownSentence(JSON.stringify(name.slice(0, MAX_NAME_SHOWN).toWellFormed()));
  throw refusedBeforeSend(
    `${shown} is not the name of a label: letters, digits and underscores, not starting with a digit. Nothing was sent.`,
  );
}

/** The path under the connection's prefix, and the parameters, of `request`. */
export function targetOf({ route, label, params = {} }: ApiRequest): {
  readonly path: string;
  readonly params: URLSearchParams;
} {
  const { path, takes } = routeOf(route);
  if (path.includes("{name}") !== (label !== undefined))
    throw new Error(`The route ${route} was asked with a wrong name`);
  for (const name of Object.keys(params)) {
    if (!takes.includes(name)) throw new Error(`The route ${route} takes no parameter ${name}`);
  }
  const named = label === undefined ? path : path.replace("{name}", labelName(label));
  return { path: `${API_PATH}/${named}`, params: new URLSearchParams(params) };
}
