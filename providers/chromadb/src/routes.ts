/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * What writes is stated here for each route and never read from its method, since a read of records is a POST too. No
 * value of the user's is in a query string: it is in a body, or is a name in the path, held to its rule and encoded.
 *
 * The server has more routes than these. Those that make, change or remove a collection, a database or a tenant, start
 * work on the server or answer nothing on a single node have no entry, so no text of the editor reaches them.
 */
import type { TextRequest } from "@libredb/provider-sdk/net";
import { notChroma, refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  readonly method: Extract<TextRequest["method"], "GET" | "POST">;
  readonly writes?: true;
  /** Where the path stands: on the server, in the tenant, in one of its databases, or in a collection by its id. */
  readonly in: "server" | "tenant" | "database" | "collection";
  readonly path: string;
  /** The most entries a listing is asked for, its one query string. */
  readonly limit?: number;
  /** A status beside success whose answer the route is asked for. */
  readonly accepts?: number;
  /** What a sign-in without the right to it may not do. */
  readonly does: string;
}

/** The most databases and collections a listing holds; one more is asked for, to tell more from as many. */
export const MAX_DATABASES = 1_000;
export const MAX_COLLECTIONS = 5_000;

const READS = "read this collection";
const WRITES = "write to this collection";

export const CHROMADB_ROUTES = Object.freeze({
  version: { method: "GET", in: "server", path: "/api/v2/version", does: "read the server's version" },
  // A server that is not ready says so with this status.
  healthcheck: {
    method: "GET",
    in: "server",
    path: "/api/v2/healthcheck",
    accepts: 503,
    does: "read the server's state",
  },
  databases: {
    method: "GET",
    in: "tenant",
    path: "/databases",
    limit: MAX_DATABASES + 1,
    does: "list the databases of this tenant",
  },
  database: { method: "GET", in: "database", path: "", does: "read this database" },
  collections: {
    method: "GET",
    in: "database",
    path: "/collections",
    limit: MAX_COLLECTIONS + 1,
    does: "list the collections of this database",
  },
  collectionsCount: {
    method: "GET",
    in: "database",
    path: "/collections_count",
    does: "count the collections of this database",
  },
  // By its name, where every route below takes its id.
  collection: { method: "GET", in: "database", path: "/collections/", does: READS },
  get: { method: "POST", in: "collection", path: "/get", does: READS },
  query: { method: "POST", in: "collection", path: "/query", does: READS },
  count: { method: "GET", in: "collection", path: "/count", does: READS },
  add: { method: "POST", writes: true, in: "collection", path: "/add", does: WRITES },
  update: { method: "POST", writes: true, in: "collection", path: "/update", does: WRITES },
  upsert: { method: "POST", writes: true, in: "collection", path: "/upsert", does: WRITES },
  delete: { method: "POST", writes: true, in: "collection", path: "/delete", does: WRITES },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof CHROMADB_ROUTES;

export interface ChromaRequest {
  readonly route: RouteName;
  readonly database?: string;
  /** A collection's name: for the route `collection`. */
  readonly collection?: string;
  /** A collection's id, as the server answered it: for every route in a collection. */
  readonly id?: string;
  /** JSON text. */
  readonly body?: string;
  /** The most MiB of the answer, where that is less than any request may take. */
  readonly maxMib?: number;
  /** What to ask for in place of an answer that is too large, as a sentence. */
  readonly remedy?: string;
}

export function routeOf(name: RouteName): Route {
  return CHROMADB_ROUTES[name];
}

const MAX_NAME = 1_000;
const MAX_NAME_SHOWN = 64;
const COLLECTION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A name of the user's as a sentence shows it: in quotes, cut, and with no character that would be drawn as nothing. */
export const shownName = (name: string): string =>
  shownSentence(JSON.stringify(name.length > MAX_NAME_SHOWN ? `${name.slice(0, MAX_NAME_SHOWN)}...` : name));

/** Why no path is formed for `name`, which `what` holds, or undefined where one is. */
export function refusesName(what: string, name: string): string | undefined {
  const fits = name !== "" && name.length <= MAX_NAME && !/^\.{1,2}$/.test(name) && !/[\p{Cc}\p{Cs}]/u.test(name);
  return fits
    ? undefined
    : `${what} must be a name of 1 to 1,000 characters without control characters, and not one or two dots alone. Nothing was sent.`;
}

function segment(what: string, name: string): string {
  const refused = refusesName(what, name);
  if (refused !== undefined) throw refusedBeforeSend(refused);
  return encodeURIComponent(name);
}

/** The id of a collection in an answer, which goes into a path only in the one form the server gives it. */
export function collectionIdOf(value: unknown): string {
  if (typeof value !== "string" || !COLLECTION_ID.test(value)) throw notChroma();
  return value;
}

/** The path of `request` in `tenant`, and the parameters of its route. */
export function targetOf(
  tenant: string,
  request: ChromaRequest,
): { readonly path: string; readonly params?: URLSearchParams } {
  const { limit } = routeOf(request.route);
  const path = pathOf(tenant, request);
  return limit === undefined ? { path } : { path, params: new URLSearchParams({ limit: String(limit) }) };
}

function pathOf(tenant: string, { route, database, collection, id }: ChromaRequest): string {
  const { in: place, path } = routeOf(route);
  const named =
    (place === "database" || place === "collection") === (database !== undefined) &&
    (route === "collection") === (collection !== undefined) &&
    (place === "collection") === (id !== undefined);
  if (!named) throw new Error(`The route ${route} was asked with the names of another`);
  if (place === "server") return path;
  const inTenant = `/api/v2/tenants/${segment("tenant", tenant)}`;
  if (database === undefined) return `${inTenant}${path}`;
  const inDatabase = `${inTenant}/databases/${segment("database", database)}`;
  if (collection !== undefined) return `${inDatabase}${path}${segment("collection", collection)}`;
  return id === undefined ? `${inDatabase}${path}` : `${inDatabase}/collections/${collectionIdOf(id)}${path}`;
}
