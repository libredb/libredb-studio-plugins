/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * Each of them reads. A route states the parameters its address may carry, and the action a key needs for it.
 */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  readonly method: "GET" | "POST";
  /** `{name}` stands for the name of a collection or of an alias. */
  readonly path: string;
  /** The names of the parameters a request may carry. */
  readonly params?: readonly string[];
  /** The action of a key that allows it, which the health of a server needs none of. */
  readonly action?: string;
  /** What a key without the action may not do. */
  readonly does: string;
}

const COLLECTION = "/collections/{name}";

export const TYPESENSE_ROUTES = Object.freeze({
  health: { method: "GET", path: "/health", does: "read the node's state" },
  debug: { method: "GET", path: "/debug", action: "debug:list", does: "read the server's version" },
  collections: {
    method: "GET",
    path: "/collections",
    params: ["limit", "exclude_fields"],
    action: "collections:list",
    does: "list collections",
  },
  collection: { method: "GET", path: COLLECTION, action: "collections:get", does: "read this collection" },
  aliases: { method: "GET", path: "/aliases", action: "aliases:list", does: "list aliases" },
  synonymSets: { method: "GET", path: "/synonym_sets", action: "synonym_sets:list", does: "list synonym sets" },
  curationSets: { method: "GET", path: "/curation_sets", action: "curation_sets:list", does: "list curation sets" },
  synonyms: {
    method: "GET",
    path: `${COLLECTION}/synonyms`,
    action: "synonyms:get",
    does: "read the synonyms of this collection",
  },
  overrides: {
    method: "GET",
    path: `${COLLECTION}/overrides`,
    action: "overrides:get",
    does: "read the curations of this collection",
  },
  presets: { method: "GET", path: "/presets", action: "presets:list", does: "list presets" },
  stopwords: { method: "GET", path: "/stopwords", action: "stopwords:list", does: "list stopwords" },
  analyticsRules: {
    method: "GET",
    path: "/analytics/rules",
    action: "analytics/rules:list",
    does: "list analytics rules",
  },
  keys: { method: "GET", path: "/keys", action: "keys:list", does: "list API keys" },
  stats: { method: "GET", path: "/stats.json", action: "stats.json:list", does: "read the server's load" },
  metrics: {
    method: "GET",
    path: "/metrics.json",
    action: "metrics.json:list",
    does: "read the server's memory and disk",
  },
  search: { method: "POST", path: "/multi_search", action: "documents:search", does: "search this collection" },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof TYPESENSE_ROUTES;

export interface TypesenseRequest {
  readonly route: RouteName;
  /** The collection or alias, for a route whose address names one and for a search. */
  readonly name?: string;
  readonly params?: Readonly<Record<string, string>>;
  /** JSON text. */
  readonly body?: string;
  /** The most MiB of the answer, where that is less than any request may take. */
  readonly maxMib?: number;
  /** What to ask for in the place of an answer that is too large. */
  readonly remedy?: string;
}

export function routeOf(name: RouteName): Route {
  return TYPESENSE_ROUTES[name];
}

const MAX_NAME_SHOWN = 64;

/** A name of the server or of the editor's text as a sentence of the package shows it. */
export function shownName(name: string): string {
  const shown = name.length > MAX_NAME_SHOWN ? `${name.slice(0, MAX_NAME_SHOWN)}...` : name;
  return shownSentence(JSON.stringify(shown));
}

/** Whether `name` can stand in an address, which drops a segment of one or two dots, whatever way they are written. */
export const isAddressable = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && name.isWellFormed();

/** `name` as one segment of a path. */
function segmentOf(name: string): string {
  if (!isAddressable(name)) {
    throw refusedBeforeSend(
      `The name ${shownName(name)} cannot stand in an address. Read it in the editor. Nothing was sent.`,
    );
  }
  return encodeURIComponent(name);
}

/** The path and the parameters of `request`. */
export function targetOf({ route, name, params = {} }: TypesenseRequest): {
  readonly path: string;
  readonly params: URLSearchParams;
} {
  const { path, params: known = [] } = routeOf(route);
  for (const each of Object.keys(params)) {
    if (!known.includes(each)) throw new Error(`The route ${route} takes no parameter ${each}`);
  }
  const search = new URLSearchParams(params);
  if (!path.includes("{name}")) return { path, params: search };
  if (name === undefined) throw new Error(`The route ${route} was asked without a name`);
  // A replacer, since a replacement text reads `$&` in a name as its own sign.
  return { path: path.replace("{name}", () => segmentOf(name)), params: search };
}
