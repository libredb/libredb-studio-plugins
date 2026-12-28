/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * A route states its method, whether it writes, and every parameter its URL may carry; `update` alone writes.
 *
 * Solr takes a parameter in the URL before the same one in the body, so what decides an answer's form, its echo and its
 * time stands in the URL, where no text of the editor reaches it (measured on 10.1.0 and 9.11.0).
 */
import type { TextRequest } from "@libredb/provider-sdk/net";
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  readonly method: Extract<TextRequest["method"], "GET" | "POST">;
  readonly writes?: true;
  /** The path under the prefix; a route that `names` a core stands behind its name. */
  readonly path: string;
  /** Whether the path begins with a name, or the parameter that holds one. */
  readonly names?: "path" | "collection" | "core";
  /** The parameters every request of the route carries. */
  readonly fixed?: Readonly<Record<string, string>>;
  /** The names of the parameters a request may add. */
  readonly options?: readonly string[];
  /** Whether the server is told how long it may search. */
  readonly timed?: true;
  /** What a user without the permission may not do. */
  readonly does: string;
}

const COLLECTIONS = "/admin/collections";
const CORES = "/admin/cores";

export const SOLR_ROUTES = Object.freeze({
  select: {
    method: "POST",
    path: "/select",
    names: "path",
    fixed: { echoParams: "none", expandMacros: "false" },
    options: ["canCancel", "queryUUID"],
    timed: true,
    does: "search this collection",
  },
  update: {
    method: "POST",
    writes: true,
    path: "/update",
    names: "path",
    fixed: { echoParams: "none" },
    options: ["commit", "commitWithin"],
    does: "change documents of this collection",
  },
  system: { method: "GET", path: "/admin/info/system", does: "read the server's state" },
  collections: { method: "GET", path: COLLECTIONS, fixed: { action: "LIST" }, does: "list collections" },
  aliases: { method: "GET", path: COLLECTIONS, fixed: { action: "LISTALIASES" }, does: "list aliases" },
  collectionState: {
    method: "GET",
    path: COLLECTIONS,
    names: "collection",
    fixed: { action: "CLUSTERSTATUS" },
    does: "read the state of this collection",
  },
  liveNodes: {
    method: "GET",
    path: COLLECTIONS,
    fixed: { action: "CLUSTERSTATUS", includeAll: "false", liveNodes: "true" },
    does: "read the state of the cluster",
  },
  collectionSize: {
    method: "GET",
    path: COLLECTIONS,
    names: "collection",
    fixed: { action: "COLSTATUS", coreInfo: "true" },
    does: "read the size of this collection",
  },
  cores: { method: "GET", path: CORES, fixed: { action: "STATUS", indexInfo: "false" }, does: "list cores" },
  coreSizes: { method: "GET", path: CORES, fixed: { action: "STATUS" }, does: "read the state of the cores" },
  coreStatus: {
    method: "GET",
    path: CORES,
    names: "core",
    fixed: { action: "STATUS" },
    does: "read the state of this core",
  },
  uniqueKey: { method: "GET", path: "/schema/uniquekey", names: "path", does: "read the schema of this collection" },
  fields: {
    method: "GET",
    path: "/schema/fields",
    names: "path",
    fixed: { showDefaults: "true" },
    does: "read the schema of this collection",
  },
  schema: { method: "GET", path: "/schema", names: "path", does: "read the schema of this collection" },
  indexFields: {
    method: "GET",
    path: "/admin/luke",
    names: "path",
    fixed: { numTerms: "0", includeIndexFieldFlags: "false" },
    does: "read the fields of this index",
  },
  cancel: {
    method: "GET",
    path: "/tasks/cancel",
    names: "path",
    options: ["queryUUID"],
    does: "cancel a search",
  },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof SOLR_ROUTES;

export interface SolrRequest {
  readonly route: RouteName;
  /** The collection, core or alias, for a route that names one. */
  readonly name?: string;
  readonly options?: Readonly<Record<string, string>>;
  /** JSON text. */
  readonly body?: string;
}

export function routeOf(name: RouteName): Route {
  return SOLR_ROUTES[name];
}

/**
 * A name as the server takes it for a new collection, but the two path segments: nothing in it needs an escape, and it
 * names one collection, where Solr reads a comma in this place as several.
 */
const COLLECTION_NAME = /^(?!-)(?!\.{1,2}$)[A-Za-z0-9._-]{1,255}$/;
const MAX_NAME_SHOWN = 64;

export function isCollectionName(name: string): boolean {
  return COLLECTION_NAME.test(name);
}

/** Why `name` is not sent, for a name `isCollectionName` refuses. */
export function notACollectionName(name: string): string {
  return `${shownSentence(JSON.stringify(name.slice(0, MAX_NAME_SHOWN)))} is not the name of a collection: letters, digits, dots, underscores and hyphens, not starting with a hyphen. Nothing was sent.`;
}

/** The path under the prefix and the parameters of `request`, whose server may search for `searchMs`. */
export function targetOf(
  { route, name, options = {} }: SolrRequest,
  searchMs: number,
): { readonly path: string; readonly params: URLSearchParams } {
  const { path, names, fixed, options: known = [], timed } = routeOf(route);
  const params = new URLSearchParams({ wt: "json", indent: "false", ...fixed });
  if (timed) params.set("timeAllowed", String(searchMs));
  for (const [option, value] of Object.entries(options)) {
    if (!known.includes(option)) throw new Error(`The route ${route} takes no parameter ${option}`);
    params.set(option, value);
  }
  if ((names === undefined) !== (name === undefined)) throw new Error(`The route ${route} was asked with a wrong name`);
  if (name === undefined) return { path, params };
  if (!isCollectionName(name)) throw refusedBeforeSend(notACollectionName(name));
  if (names === "path") return { path: `/${name}${path}`, params };
  params.set(names as string, name);
  return { path, params };
}
