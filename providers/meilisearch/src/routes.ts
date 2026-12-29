/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * A route states its method, whether it writes, what it answers and every parameter its URL may carry.
 */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  readonly method: "GET" | "POST" | "PUT";
  readonly writes?: true;
  /** `{index}` stands for the name of an index and `{task}` for the number of a task. */
  readonly path: string;
  /** The status of a success: a write is accepted, and a task carries it out. */
  readonly status: 200 | 202;
  /** The names of the parameters a request may carry. */
  readonly params?: readonly string[];
  /** What a key without the permission may not do. */
  readonly does: string;
}

const INDEX = "/indexes/{index}";
const SETTINGS = "read the settings of this index";

export const MEILISEARCH_ROUTES = Object.freeze({
  health: { method: "GET", path: "/health", status: 200, does: "read the server's state" },
  version: { method: "GET", path: "/version", status: 200, does: "read the server's version" },
  indexes: { method: "GET", path: "/indexes", status: 200, params: ["limit"], does: "list indexes" },
  index: { method: "GET", path: INDEX, status: 200, does: "read this index" },
  stats: { method: "GET", path: "/stats", status: 200, does: "read the server's statistics" },
  indexStats: { method: "GET", path: `${INDEX}/stats`, status: 200, does: "read the statistics of this index" },
  settings: { method: "GET", path: `${INDEX}/settings`, status: 200, does: SETTINGS },
  pagination: { method: "GET", path: `${INDEX}/settings/pagination`, status: 200, does: SETTINGS },
  faceting: { method: "GET", path: `${INDEX}/settings/faceting`, status: 200, does: SETTINGS },
  fetch: { method: "POST", path: `${INDEX}/documents/fetch`, status: 200, does: "read documents of this index" },
  search: { method: "POST", path: `${INDEX}/search`, status: 200, does: "search this index" },
  tasks: {
    method: "GET",
    path: "/tasks",
    status: 200,
    params: ["limit", "uids", "statuses", "types", "indexUids"],
    does: "list tasks",
  },
  task: { method: "GET", path: "/tasks/{task}", status: 200, does: "read a task" },
  add: {
    method: "POST",
    writes: true,
    path: `${INDEX}/documents`,
    status: 202,
    does: "add documents to this index",
  },
  update: {
    method: "PUT",
    writes: true,
    path: `${INDEX}/documents`,
    status: 202,
    does: "add documents to this index",
  },
  deleteIds: {
    method: "POST",
    writes: true,
    path: `${INDEX}/documents/delete-batch`,
    status: 202,
    does: "delete documents of this index",
  },
  deleteFilter: {
    method: "POST",
    writes: true,
    path: `${INDEX}/documents/delete`,
    status: 202,
    does: "delete documents of this index",
  },
  cancelTask: {
    method: "POST",
    writes: true,
    path: "/tasks/cancel",
    status: 200,
    params: ["uids"],
    does: "cancel tasks",
  },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof MEILISEARCH_ROUTES;

export interface MeilisearchRequest {
  readonly route: RouteName;
  /** The index, for a route that names one. */
  readonly index?: string;
  /** The number of the task, for a route that names one. */
  readonly task?: number;
  readonly params?: Readonly<Record<string, string>>;
  /** JSON text. */
  readonly body?: string;
  /** The most MiB of the answer, where that is less than any request may take. */
  readonly maxMib?: number;
  /** What to ask for in the place of an answer that is too large. */
  readonly remedy?: string;
}

export function routeOf(name: RouteName): Route {
  return MEILISEARCH_ROUTES[name];
}

const INDEX_NAME = /^[A-Za-z0-9_-]{1,400}$/;
const MAX_NAME_SHOWN = 64;

export function isIndexName(name: string): boolean {
  return INDEX_NAME.test(name);
}

/** Why `name` is not sent, for a name `isIndexName` refuses. */
export function notAnIndexName(name: string): string {
  return `${shownSentence(JSON.stringify(name.slice(0, MAX_NAME_SHOWN)))} is not the name of an index: 1 to 400 letters, digits, hyphens and underscores. Nothing was sent.`;
}

/** The path and the parameters of `request`. */
export function targetOf({ route, index, task, params = {} }: MeilisearchRequest): {
  readonly path: string;
  readonly params: URLSearchParams;
} {
  const { path, params: known = [] } = routeOf(route);
  if (path.includes("{index}") !== (index !== undefined) || path.includes("{task}") !== (task !== undefined)) {
    throw new Error(`The route ${route} was asked with a wrong name`);
  }
  if (index !== undefined && !isIndexName(index)) throw refusedBeforeSend(notAnIndexName(index));
  if (task !== undefined && !(Number.isSafeInteger(task) && task >= 0)) throw new Error("A task has a whole number");
  for (const name of Object.keys(params)) {
    if (!known.includes(name)) throw new Error(`The route ${route} takes no parameter ${name}`);
  }
  return {
    path: path.replace("{index}", index ?? "").replace("{task}", String(task)),
    params: new URLSearchParams(params),
  };
}
