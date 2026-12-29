/**
 * The tree: the catalogs the principal may use, their schemas, and the tables, views, volumes and functions of each,
 * all from Unity Catalog's own calls. None of them runs a statement, so none starts a warehouse.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  ForeignKeySchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { MAX_COLUMNS } from "./answer";
import type { JsonObject, Send } from "./client";
import { DatabricksError, isPermissionRefusal, refusedBeforeSend } from "./errors";
import { notDatabricks } from "./refusals";

const MAX_CATALOGS = 1_000;
const MAX_SCHEMAS = 5_000;
const MAX_OBJECTS = 10_000;
/** The most parts of a list in a row without an entry: Databricks sends such parts, and says that more follows. */
const MAX_EMPTY_PAGES = 100;
/** The descriptions one call holds, in the bytes they were sent in; the rest is left out and said to be. */
const MAX_DESCRIBED_MIB = 32;

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_COLUMNS = `The table has more than ${many(MAX_COLUMNS)} columns, the most this package reads.`;
const NO_ENTRIES = `Unity Catalog answered ${MAX_EMPTY_PAGES} parts of a list in a row without an entry in them, so its reading was given up.`;
const NO_NAME =
  "A name of Unity Catalog holds no dot, slash, space or control character, so nothing has this name. Nothing was sent.";

/** What the tree reads of a connection. */
export interface TreeScope {
  readonly send: Send;
  readonly catalog: string | undefined;
  readonly schema: string | undefined;
}

type ListOperation = "catalogs" | "schemas" | "tables" | "volumes" | "functions";

/** The kinds of `table_type`; every other type, and none, is a table. */
const TABLE_KINDS: ReadonlyMap<unknown, string> = new Map([
  ["VIEW", "view"],
  ["MATERIALIZED_VIEW", "materialized-view"],
  ["STREAMING_TABLE", "streaming-table"],
  ["METRIC_VIEW", "metric-view"],
]);
const kindOf = ({ table_type }: JsonObject): string => TABLE_KINDS.get(table_type) ?? "table";
const RELATIONS: readonly string[] = ["table", ...TABLE_KINDS.values()];

/** Lists leave out what the tree does not show. */
const BARE = { omit_columns: "true", omit_properties: "true", omit_username: "true" } as const;

/** By code point, which is the order of the bytes of UTF-8. */
function byName(left: { readonly name: string }, right: { readonly name: string }): number {
  return Buffer.compare(Buffer.from(left.name, "utf8"), Buffer.from(right.name, "utf8"));
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `name` can be one part of a full name, which is written with dots between its parts. */
const isName = (name: unknown): name is string =>
  typeof name === "string" && name !== "" && !/[./ \x00-\x1f\x7f]/.test(name);

interface ListedPage {
  readonly items: readonly JsonObject[];
  readonly bytes: number;
}

/** The parts of a list, each asked for when the one before it was read. */
async function* pagesOf(
  { send }: TreeScope,
  operation: ListOperation,
  query: Readonly<Record<string, string>>,
): AsyncGenerator<ListedPage> {
  const seen = new Set<string>();
  let token: string | undefined;
  let empty = 0;
  do {
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the token the one before it answered.
    const { body, bytes } = await send({
      operation,
      // A size of 0 leaves the size of a part to the server.
      query: { ...query, max_results: "0", ...(token === undefined ? {} : { page_token: token }) },
    });
    const { [operation]: listed = [], next_page_token: next } = body;
    if (!Array.isArray(listed) || !listed.every(isObject)) throw notDatabricks();
    if (next !== undefined && next !== null && typeof next !== "string") throw notDatabricks();
    empty = listed.length === 0 ? empty + 1 : 0;
    if (empty === MAX_EMPTY_PAGES) throw new DatabricksError("query", NO_ENTRIES);
    yield { items: listed, bytes };
    token = next === null || next === "" ? undefined : next;
    if (token === undefined) return;
    // A server that hands a part on again would be read without end.
    if (seen.has(token)) throw notDatabricks();
    seen.add(token);
  } while (true);
}

/** Every entry of a list of at most `most` that has a name; more of them are refused with `tooMany`. */
async function everyOf(
  scope: TreeScope,
  operation: ListOperation,
  query: Readonly<Record<string, string>>,
  most: number,
  tooMany: string,
): Promise<readonly { readonly name: string; readonly kind: string }[]> {
  const entries: { name: string; kind: string }[] = [];
  let listed = 0;
  for await (const { items } of pagesOf(scope, operation, query)) {
    listed += items.length;
    if (listed > most) throw new DatabricksError("query", tooMany);
    for (const item of items) if (isName(item.name)) entries.push({ name: item.name, kind: kindOf(item) });
  }
  return entries.sort(byName);
}

export async function listContainers(scope: TreeScope, parent: readonly string[] = []): Promise<readonly Container[]> {
  const [catalog, ...rest] = parent;
  if (rest.length > 0) throw refusedBeforeSend("A schema holds no schemas. Nothing was sent.");
  if (catalog === undefined) {
    const tooMany = `This workspace has more than ${many(MAX_CATALOGS)} catalogs, more than the tree lists.`;
    const listed = await everyOf(scope, "catalogs", {}, MAX_CATALOGS, tooMany);
    return listed.map(({ name }) => ({
      path: [name],
      name,
      level: 0,
      ...(name === scope.catalog ? { isSessionDefault: true } : {}),
    }));
  }
  requireNames(parent);
  const tooMany = `This catalog has more than ${many(MAX_SCHEMAS)} schemas, more than the tree lists.`;
  const listed = await everyOf(scope, "schemas", { catalog_name: catalog }, MAX_SCHEMAS, tooMany);
  return listed.map(({ name }) => ({
    path: [catalog, name],
    name,
    level: 1,
    ...(catalog === scope.catalog && name === scope.schema ? { isSessionDefault: true } : {}),
  }));
}

function requireNames(path: readonly string[]): void {
  if (!path.every(isName)) throw refusedBeforeSend(NO_NAME);
}

function schemaOf(container: readonly string[]): { readonly catalog_name: string; readonly schema_name: string } {
  const [catalog, schema, ...rest] = container;
  if (catalog === undefined || schema === undefined || rest.length > 0) {
    throw refusedBeforeSend("A schema is named by its catalog and its name. Nothing was sent.");
  }
  requireNames(container);
  return { catalog_name: catalog, schema_name: schema };
}

/** The list an object of `kind` stands in. */
function listOf(kind: string): "tables" | "volumes" | "functions" {
  return kind === "volume" ? "volumes" : kind === "function" ? "functions" : "tables";
}

function entriesOf(scope: TreeScope, container: readonly string[], list: "tables" | "volumes" | "functions") {
  const query = { ...schemaOf(container), ...(list === "tables" ? BARE : {}) };
  const tooMany = `This schema has more than ${many(MAX_OBJECTS)} ${list}, more than the tree lists.`;
  return everyOf(scope, list, query, MAX_OBJECTS, tooMany);
}

export async function countObjects(
  scope: TreeScope,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  schemaOf(container);
  /** What `list` holds of each of `kinds`; a list this token may not read, or that is too long, has no count. */
  const counted = async (list: "tables" | "volumes" | "functions", kinds: readonly string[]) => {
    try {
      const entries = await entriesOf(scope, container, list);
      const counts = new Map(kinds.map((kind) => [kind, 0]));
      if (list !== "tables") return kinds.map((kind) => [kind, { count: entries.length }] as const);
      for (const { kind } of entries) counts.set(kind, (counts.get(kind) ?? 0) + 1);
      return [...counts].map(([kind, count]) => [kind, { count }] as const);
    } catch (error) {
      const isOfTheList = isPermissionRefusal(error) || (error instanceof DatabricksError && error.kind === "query");
      if (!isOfTheList) throw error;
      return kinds.map((kind) => [kind, { unavailable: error.message }] as const);
    }
  };
  const lists = await Promise.all([
    counted("tables", RELATIONS),
    counted("volumes", ["volume"]),
    counted("functions", ["function"]),
  ]);
  return Object.fromEntries(lists.flat());
}

export async function listObjects(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const list = listOf(kind);
  const entries = await entriesOf(scope, container, list);
  return entries
    .filter((each) => list !== "tables" || each.kind === kind)
    .map(({ name }) => ({ path: [...container, name], name, kind }));
}

/** The names a constraint lists; one of another form names none. */
const namesIn = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];

/** The keys a table states, which Databricks does not enforce. */
function keysOf(table: JsonObject): {
  readonly primary: ReadonlySet<string>;
  readonly foreignKeys: ForeignKeySchema[];
} {
  const constraints = Array.isArray(table.table_constraints) ? table.table_constraints.filter(isObject) : [];
  const primary = new Set<string>();
  const foreignKeys: ForeignKeySchema[] = [];
  for (const { primary_key_constraint: key, foreign_key_constraint: other } of constraints) {
    if (isObject(key)) for (const name of namesIn(key.child_columns)) primary.add(name);
    if (!isObject(other) || typeof other.parent_table !== "string") continue;
    const [columns, parents] = [namesIn(other.child_columns), namesIn(other.parent_columns)];
    const referencedPath = other.parent_table.split(".");
    const isPath = referencedPath.length === 3 && referencedPath.every(isName);
    for (const [at, columnName] of columns.entries()) {
      const referencedColumn = parents[at];
      if (referencedColumn === undefined) continue;
      foreignKeys.push({
        columnName,
        referencedTable: other.parent_table,
        ...(isPath ? { referencedPath } : {}),
        referencedColumn,
      });
    }
  }
  return { primary, foreignKeys };
}

function detailOf(path: readonly string[], table: JsonObject): ObjectDetail {
  const { columns = [] } = table;
  if (!Array.isArray(columns) || !columns.every(isObject)) throw notDatabricks();
  if (columns.length > MAX_COLUMNS) throw new DatabricksError("byte-budget-refusal", TOO_MANY_COLUMNS);
  const isPlaced = columns.every(({ position }) => typeof position === "number");
  const ordered = isPlaced
    ? columns.toSorted((left, right) => (left.position as number) - (right.position as number))
    : columns;
  const { primary, foreignKeys } = keysOf(table);
  return {
    path,
    columns: ordered.map(({ name, type_text, nullable }): ColumnSchema => {
      if (typeof name !== "string" || name === "") throw notDatabricks();
      return {
        name,
        type: typeof type_text === "string" ? type_text : "",
        nullable: nullable !== false,
        isPrimary: primary.has(name),
      };
    }),
    indexes: [],
    foreignKeys,
  };
}

/** What Unity Catalog says of the one object `path` names. */
export async function describeObject(scope: TreeScope, path: readonly string[], kind: string): Promise<JsonObject> {
  if (path.length !== 3) {
    throw refusedBeforeSend("An object is named by its catalog, its schema and its name. Nothing was sent.");
  }
  requireNames(path);
  const operation = ({ tables: "table", volumes: "volume", functions: "function" } as const)[listOf(kind)];
  const { body } = await scope.send({ operation, parts: [path.join(".")] });
  if (typeof body.name !== "string") throw notDatabricks();
  return body;
}

export async function describeOne(scope: TreeScope, path: readonly string[]): Promise<ObjectDetail> {
  return detailOf(path, await describeObject(scope, path, "table"));
}

/** The relations of one kind with their columns, which a list holds, so that no table is asked for by itself. */
export async function describeAll(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
  limit = MAX_OBJECTS,
): Promise<ObjectDetailBatch> {
  const details: { readonly name: string; readonly detail: ObjectDetail }[] = [];
  let [bytes, listed] = [0, 0];
  let cut = false;
  const query = { ...schemaOf(container), omit_properties: "true", omit_username: "true" };
  for await (const page of pagesOf(scope, "tables", query)) {
    bytes += page.bytes;
    listed += page.items.length;
    cut = bytes > MAX_DESCRIBED_MIB * 1_048_576 || listed > MAX_OBJECTS;
    if (cut) break;
    for (const item of page.items) {
      const { name } = item;
      if (!isName(name) || kindOf(item) !== kind) continue;
      cut = details.length === limit;
      if (cut) break;
      details.push({ name, detail: detailOf([...container, name], item) });
    }
    if (cut) break;
  }
  const reason = `The first ${many(details.length)} that Unity Catalog listed are described.`;
  return {
    details: details.sort(byName).map(({ detail }) => detail),
    ...(cut ? { truncated: { limit: details.length, reason } } : {}),
  };
}
