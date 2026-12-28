/**
 * The tree: the databases a user may see, each with its documents as one object, and the views and design documents its
 * design documents hold. A database declares no fields, so the columns of its documents are those of a small sample.
 *
 * In a path the name of a design document or a view is written with `%` and `/` as `%25` and `%2F`, since either may
 * stand in one, and a view's path holds both names with a `/` between them.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { isObject, isRawNumber, type JsonObject, memberOf } from "./answer";
import type { Answer, Send } from "./client";
import { createColumns, hasColumn, MAX_COLUMNS } from "./columns";
import { CouchdbError, isPermissionRefusal, isTooLarge, notCouchdb, refusedBeforeSend } from "./errors";
import { MAX_DATABASES, MAX_DESIGNS, refusesDatabaseName, refusesPathName } from "./routes";
import { objectsOf } from "./rows";

export const SAMPLED_DOCUMENTS = 50;
const MAX_DESCRIBED = 200;
/** The path of a database's documents, which CouchDB lists under this name. */
const ALL_DOCS = "_all_docs";
const DESIGN = "_design/";
const COUNT = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_DATABASES = `This server has more than ${COUNT(MAX_DATABASES)} databases, more than the tree lists. Fill in Database.`;
const TOO_MANY_DESIGNS = `This database has more than ${COUNT(MAX_DESIGNS)} design documents, more than the tree lists.`;
const NO_LIST = "fill in Database, since only a server administrator may list the databases";
const NO_SUCH_OBJECT = "This database has no such object: refresh the tree.";

/** The databases of the server but its own, in the server's order. */
export async function listDatabases(send: Send): Promise<readonly string[]> {
  const { body } = await send({ route: "databases" });
  if (!Array.isArray(body) || !body.every((name) => typeof name === "string")) throw notCouchdb();
  if (body.length > MAX_DATABASES) throw new CouchdbError("byte-budget-refusal", TOO_MANY_DATABASES);
  return (body as string[]).filter((name) => refusesDatabaseName(name) === undefined);
}

export async function listContainers(send: Send, database: string | undefined): Promise<TreeContainersAnswer> {
  const container = (name: string): Container => ({ path: [name], name, level: 0 });
  if (database !== undefined) return { containers: [container(database)] };
  try {
    return { containers: (await listDatabases(send)).map(container) };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { containers: [], needsConfiguration: NO_LIST };
  }
}

export interface Design {
  /** The name behind `_design/`. */
  readonly name: string;
  readonly document: JsonObject;
}

interface View {
  readonly design: Design;
  readonly name: string;
  readonly view: JsonObject;
}

/** The design documents of a database. One whose name no path here can hold is left out. */
async function readDesigns(send: Send, db: string): Promise<readonly Design[]> {
  const rows = objectsOf((await send({ route: "designs", db })).body, "rows");
  if (rows.length > MAX_DESIGNS) throw new CouchdbError("byte-budget-refusal", TOO_MANY_DESIGNS);
  return rows.flatMap(({ id, doc }) => {
    if (typeof id !== "string" || !id.startsWith(DESIGN) || !isObject(doc)) return [];
    const name = id.slice(DESIGN.length);
    return refusesPathName("design", name) === undefined ? [{ name, document: doc }] : [];
  });
}

/** The views a user can read by name. The index of a Mango query is kept as a view as well, and is no such one. */
function viewsOf(designs: readonly Design[]): readonly View[] {
  return designs.flatMap((design) => {
    const views = memberOf(design.document, "views");
    if (memberOf(design.document, "language") === "query" || !isObject(views)) return [];
    return Object.entries(views).flatMap(([name, view]) => {
      const readable = typeof memberOf(view, "map") === "string" && refusesPathName("view", name) === undefined;
      return readable ? [{ design, name, view: view as JsonObject }] : [];
    });
  });
}

const written = (name: string): string => name.replaceAll("%", "%25").replaceAll("/", "%2F");
const read = (segment: string): string => segment.replaceAll("%2F", "/").replaceAll("%25", "%");
const viewSegment = ({ design, name }: View): string => `${written(design.name)}/${written(name)}`;

/** The names of a design document and a view in the last part of a path, `view` undefined for a design document. */
export function namesOf(segment: string): { readonly design: string; readonly view: string | undefined } {
  const [design = "", view] = segment.split("/", 2);
  return { design: read(design), view: view === undefined ? undefined : read(view) };
}

/** The two parts of an object's path. */
export function placeOf(path: readonly string[]): { readonly db: string; readonly segment: string } {
  const [db, segment, ...rest] = path;
  if (db === undefined || segment === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of CouchDB is named by its database and its own name. Nothing was sent.");
  }
  return { db, segment };
}

/** The one database a container is. */
function databaseOf(container: readonly string[]): string {
  const [db, ...rest] = container;
  if (db === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of CouchDB holds databases and no level under one. Nothing was sent.");
  }
  return db;
}

export async function countObjects(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const documents = { count: 1 };
  try {
    const designs = await readDesigns(send, databaseOf(container));
    return { documents, view: { count: viewsOf(designs).length }, design: { count: designs.length } };
  } catch (error) {
    if (!isPermissionRefusal(error) && !isTooLarge(error)) throw error;
    const unavailable = { unavailable: error.message };
    return { documents, view: unavailable, design: unavailable };
  }
}

export async function listObjects(
  send: Send,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const db = databaseOf(container);
  if (kind === "documents") return [{ path: [db, ALL_DOCS], name: ALL_DOCS, kind }];
  const designs = await readDesigns(send, db);
  if (kind === "design") return designs.map(({ name }) => ({ path: [db, written(name)], name, kind }));
  return viewsOf(designs).map((view) => ({
    path: [db, viewSegment(view)],
    name: `${view.design.name}/${view.name}`,
    kind,
  }));
}

/** The first documents of a database, fewer where they are too large for one answer. */
async function sampleOf(send: Send, db: string, limit = SAMPLED_DOCUMENTS): Promise<readonly JsonObject[]> {
  try {
    const { body } = await send({ route: "find", db, body: JSON.stringify({ selector: {}, limit }) });
    return objectsOf(body, "docs", limit);
  } catch (error) {
    if (!isTooLarge(error) || limit === 1) throw error;
    return sampleOf(send, db, Math.floor(limit / 4) || 1);
  }
}

function typeOf(value: unknown): string {
  if (isRawNumber(value)) return "number";
  return Array.isArray(value) ? "array" : typeof value;
}

function columnsOf(sample: readonly JsonObject[]): readonly ColumnSchema[] {
  const seen = new Map<string, { readonly types: Set<string>; values: number }>(
    ["_id", "_rev"].map((name) => [name, { types: new Set(["string"]), values: sample.length }]),
  );
  for (const document of sample) {
    for (const [name, value] of Object.entries(document)) {
      if (name === "_id" || name === "_rev" || !hasColumn(name)) continue;
      const member = seen.get(name) ?? { types: new Set<string>(), values: 0 };
      if (seen.size < MAX_COLUMNS) seen.set(name, member);
      if (value === null) continue;
      member.types.add(typeOf(value));
      member.values += 1;
    }
  }
  // A field with an empty name is called as in a result.
  const names = createColumns().add([...seen.keys()].map((name) => ({ [name]: null })));
  return [...seen].map(([name, { types, values }], at) => ({
    name: names[at]?.name ?? name,
    type: [...types].join(" | "),
    nullable: values < sample.length,
    isPrimary: name === "_id",
    provenance: "sampled",
  }));
}

/** The indexes for queries, without the one every database has over its ids. */
async function indexesOf(send: Send, db: string): Promise<ObjectDetail["indexes"]> {
  try {
    const { body } = await send({ route: "indexes", db });
    return objectsOf(body, "indexes")
      .filter(({ type, name }) => type !== "special" && typeof name === "string")
      .map(({ name, def }): IndexSchema => {
        const fields = memberOf(def, "fields");
        const columns = Array.isArray(fields) ? fields.filter(isObject).flatMap((field) => Object.keys(field)) : [];
        return { name: name as string, columns, unique: false };
      });
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { unavailable: error.message };
  }
}

const VIEW_COLUMNS: readonly ColumnSchema[] = Object.freeze(
  ["id", "key", "value"].map((name) => Object.freeze({ name, type: "", nullable: true, isPrimary: false })),
);
const viewDetail = (path: readonly string[]): ObjectDetail => ({
  path,
  columns: VIEW_COLUMNS,
  indexes: [],
  foreignKeys: [],
});

/** A view's rows have the same three members whatever its function, so nothing is asked for one. */
export async function describeOne(send: Send, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const { db } = placeOf(path);
  if (kind === "view") return viewDetail(path);
  const [sample, indexes] = await Promise.all([sampleOf(send, db), indexesOf(send, db)]);
  return { path, columns: columnsOf(sample), indexes, foreignKeys: [] };
}

export async function describeAll(
  send: Send,
  { container, kind, limit = MAX_DESCRIBED }: { container: readonly string[]; kind: string; limit?: number },
): Promise<ObjectDetailBatch> {
  const db = databaseOf(container);
  if (kind === "documents") return { details: [await describeOne(send, [db, ALL_DOCS], kind)] };
  const views = viewsOf(await readDesigns(send, db));
  return {
    details: views.slice(0, limit).map((view) => viewDetail([db, viewSegment(view)])),
    ...(views.length > limit
      ? { truncated: { limit, reason: `The first ${COUNT(limit)} views of this database are described.` } }
      : {}),
  };
}

/** The design document `path` names, and its view where it names one. */
export async function findDesign(
  send: Send,
  path: readonly string[],
): Promise<{ readonly design: Design; readonly view: View | undefined }> {
  const { db, segment } = placeOf(path);
  const names = namesOf(segment);
  const design = (await readDesigns(send, db)).find(({ name }) => name === names.design);
  const view = viewsOf(design === undefined ? [] : [design]).find(({ name }) => name === names.view);
  if (design === undefined || (names.view !== undefined && view === undefined)) {
    throw new CouchdbError("query", NO_SUCH_OBJECT);
  }
  return { design, view };
}
