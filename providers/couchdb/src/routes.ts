/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * `write` alone writes. No query string holds a value of the user's: what a user writes is in a body, or is a name in
 * the path, held to its rule and encoded.
 *
 * CouchDB keeps its users' password hashes and the passwords of replications in databases of its own, whose names, or
 * the last part of whose names, start with an underscore. No name with such a part becomes a path here.
 */
import type { TextRequest } from "@libredb/provider-sdk/net";
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

interface Route {
  readonly method: Extract<TextRequest["method"], "GET" | "POST">;
  readonly writes?: true;
  /** The path, behind the database's name where the route stands in one. */
  readonly path: string;
  /** Where the path stands: on the server, in a database, or in a partition of one where the request names it. */
  readonly in: "server" | "database" | "partition";
  readonly params?: Readonly<Record<string, string>>;
  /** A status beside success whose answer the route is asked for. */
  readonly accepts?: number;
  /** What a user without the right to it may not do. */
  readonly does: string;
}

/** The most databases and design documents a listing holds; one more is asked for, to tell more from as many. */
export const MAX_DATABASES = 10_000;
export const MAX_DESIGNS = 1_000;

const READS = "read this database";

export const COUCHDB_ROUTES = Object.freeze({
  root: { method: "GET", path: "/", in: "server", does: "read the server's version" },
  session: { method: "GET", path: "/_session", in: "server", does: "sign in" },
  // A node in maintenance mode says so with this status.
  up: { method: "GET", path: "/_up", in: "server", accepts: 404, does: "read the server's state" },
  databases: {
    method: "GET",
    path: "/_all_dbs",
    in: "server",
    params: { limit: String(MAX_DATABASES + 1) },
    does: "list databases",
  },
  databaseInfos: { method: "POST", path: "/_dbs_info", in: "server", does: "read the sizes of databases" },
  database: { method: "GET", path: "", in: "database", does: READS },
  security: { method: "GET", path: "/_security", in: "database", does: "read who may use this database" },
  indexes: { method: "GET", path: "/_index", in: "database", does: "read the indexes of this database" },
  designs: {
    method: "GET",
    path: "/_design_docs",
    in: "database",
    params: { include_docs: "true", limit: String(MAX_DESIGNS + 1) },
    does: "read the design documents of this database",
  },
  find: { method: "POST", path: "/_find", in: "partition", does: READS },
  explain: { method: "POST", path: "/_explain", in: "partition", does: READS },
  allDocs: { method: "POST", path: "/_all_docs", in: "partition", does: READS },
  view: { method: "POST", path: "/_design/", in: "partition", does: "read this view" },
  revisions: { method: "POST", path: "/_bulk_get", in: "database", does: READS },
  write: { method: "POST", writes: true, path: "/_bulk_docs", in: "database", does: "write to this database" },
  system: { method: "GET", path: "/_node/_local/_system", in: "server", does: "read the figures of this node" },
  membership: { method: "GET", path: "/_membership", in: "server", does: "read the nodes of the cluster" },
  tasks: { method: "GET", path: "/_active_tasks", in: "server", does: "read the running tasks" },
} satisfies Record<string, Route>);

export type RouteName = keyof typeof COUCHDB_ROUTES;

export interface CouchRequest {
  readonly route: RouteName;
  readonly db?: string | undefined;
  readonly partition?: string | undefined;
  /** The design document's name after `_design/`, and the view's: for the route `view`. */
  readonly design?: string | undefined;
  readonly view?: string | undefined;
  /** JSON text. */
  readonly body?: string;
  /** The most MiB of the answer, where that is less than any request may take. */
  readonly maxMib?: number;
  /** What to ask for in place of an answer that is too large, as a sentence. */
  readonly remedy?: string;
  /** What follows the sentence of a request that ran out of time. */
  readonly late?: string;
}

export function routeOf(name: RouteName): Route {
  return COUCHDB_ROUTES[name];
}

const DATABASE_NAME = /^[a-z][a-z0-9_$()+/-]{0,254}$/;
/** A part that starts with an underscore names a database of CouchDB's own, wherever it stands. */
const OWN_PART = /(?:^|\/)_/;
const MAX_PATH_NAME = 1_000;
const MAX_NAME_SHOWN = 64;

/** A name of the user's as a sentence shows it: in quotes, cut, and with no character that would be drawn as nothing. */
export const shownName = (name: string): string =>
  shownSentence(JSON.stringify(name.length > MAX_NAME_SHOWN ? `${name.slice(0, MAX_NAME_SHOWN)}...` : name));

/** Why no path is formed for the database `name`, or undefined where one is. */
export function refusesDatabaseName(name: string): string | undefined {
  if (OWN_PART.test(name)) {
    return `${shownName(name)} is one of CouchDB's own databases, which hold password hashes and the passwords of replications: they are not opened here. Nothing was sent.`;
  }
  return DATABASE_NAME.test(name)
    ? undefined
    : `${shownName(name)} is not the name of a database: lower case letters, digits and _ $ ( ) + - /, starting with a letter. Nothing was sent.`;
}

/** Why no path is formed for `name` as a design document, a view or a partition, or undefined where one is. */
export function refusesPathName(what: "design" | "view" | "partition", name: string): string | undefined {
  if (what === "design" && name.startsWith("_design/")) return "design is the name after _design/. Nothing was sent.";
  const fits = name !== "" && name.length <= MAX_PATH_NAME && !/^\.{1,2}$/.test(name);
  return fits && !/[\p{Cc}\p{Cs}]/u.test(name)
    ? undefined
    : `${what} is a name of 1 to 1,000 characters without a control character, and not . or .. alone. Nothing was sent.`;
}

function segment(what: "design" | "view" | "partition", name: string): string {
  const refused = refusesPathName(what, name);
  if (refused !== undefined) throw refusedBeforeSend(refused);
  return encodeURIComponent(name);
}

/** The path and the parameters of `request`. */
export function targetOf(request: CouchRequest): { readonly path: string; readonly params?: URLSearchParams } {
  const { route, db, partition, design, view } = request;
  const { path, in: place, params: fixed } = routeOf(route);
  const params = fixed === undefined ? {} : { params: new URLSearchParams(fixed) };
  const named = (place === "server") === (db === undefined);
  const parted = partition === undefined || place === "partition";
  const viewed = (route === "view") === (design !== undefined) && (route === "view") === (view !== undefined);
  if (!named || !parted || !viewed) throw new Error(`The route ${route} was asked with the names of another`);
  if (db === undefined) return { path, ...params };
  const refused = refusesDatabaseName(db);
  if (refused !== undefined) throw refusedBeforeSend(refused);
  const database = `/${encodeURIComponent(db)}`;
  const inside = partition === undefined ? "" : `/_partition/${segment("partition", partition)}`;
  const tail =
    design === undefined || view === undefined ? "" : `${segment("design", design)}/_view/${segment("view", view)}`;
  return { path: `${database}${inside}${path}${tail}`, ...params };
}
