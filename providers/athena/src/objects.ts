/**
 * The tree: the data sources of the account and Region, their databases, and the tables and views of each, all from
 * the catalog's own calls. None of them runs a query. A data source that is not the Glue Data Catalog answers these
 * calls by running a Lambda function, which AWS bills, so it is listed and not opened.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { MAX_COLUMNS } from "./answer";
import type { JsonObject, Send } from "./client";
import { AthenaError, isPermissionRefusal, refusedBeforeSend } from "./errors";
import type { OperationName } from "./operations";
import { notAthena } from "./refusals";

/** The most one listing answers, as the reference states it. */
const PER_REQUEST = 50;
const MAX_CATALOGS = 1_000;
const MAX_DATABASES = 5_000;
const MAX_TABLES = 10_000;
/** The descriptions one call holds, in the bytes they were sent in; the rest is left out and said to be. */
const MAX_DESCRIBED_MIB = 32;

/** The data source a name without one is looked up in. */
export const DEFAULT_CATALOG = "AwsDataCatalog";
/** The only type whose listing runs nothing. */
const GLUE = "GLUE";

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_CATALOGS = `This account has more than ${many(MAX_CATALOGS)} data sources here, the most the tree lists.`;
const TOO_MANY_DATABASES = `This data source holds more than ${many(MAX_DATABASES)} databases, the most the tree lists. Run SHOW DATABASES in the editor.`;
const TOO_MANY_TABLES = `This database holds more than ${many(MAX_TABLES)} tables, the most the tree lists. Query information_schema.tables in the editor, which AWS bills.`;

const TOO_MANY_COLUMNS = `The table has more than ${many(MAX_COLUMNS)} columns, the most this provider reads.`;

/** What the tree reads of a connection. */
export interface TreeScope {
  readonly send: Send;
  readonly workgroup: string;
  readonly database: string | undefined;
  /** The type of each data source, as the last listing of them stated it. */
  readonly catalogTypes: Map<string, string>;
}

/** What a table's request names; `name` is left out for the database's whole list. */
interface TableScope {
  readonly CatalogName: string;
  readonly DatabaseName: string;
}

/** By code point, which is the order of the bytes of UTF-8. */
function byName(left: { readonly name: string }, right: { readonly name: string }): number {
  return Buffer.compare(Buffer.from(left.name, "utf8"), Buffer.from(right.name, "utf8"));
}

function nameIn(described: JsonObject, member: string): string {
  const name = described[member];
  if (typeof name !== "string" || name === "") throw notAthena();
  return name;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ListedPage {
  readonly items: readonly JsonObject[];
  readonly bytes: number;
}

/** The pages of a listing, each asked for when the one before it was read. */
async function* pagesOf(
  { send, workgroup }: TreeScope,
  operation: OperationName,
  body: JsonObject,
  member: string,
): AsyncGenerator<ListedPage> {
  let token: unknown;
  do {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the token the one before it answered.
    const answer = await send({
      operation,
      body: {
        ...body,
        MaxResults: PER_REQUEST,
        WorkGroup: workgroup,
        ...(token === undefined ? {} : { NextToken: token }),
      },
    });
    const { [member]: listed = [], NextToken: next } = answer.body;
    if (!Array.isArray(listed) || !listed.every(isObject)) throw notAthena();
    // A server that hands the same page on again would be read without end.
    if (next !== undefined && next !== null && (typeof next !== "string" || next === token)) throw notAthena();
    yield { items: listed, bytes: answer.bytes };
    token = next === null || next === "" ? undefined : next;
  } while (token !== undefined);
}

/** Every item of a listing of at most `most`, each as `shape` makes it. */
async function everyOf<Shape>(
  pages: AsyncGenerator<ListedPage>,
  most: number,
  tooMany: string,
  shape: (item: JsonObject) => Shape,
): Promise<readonly Shape[]> {
  const shapes: Shape[] = [];
  let requests = 0;
  for await (const { items } of pages) {
    requests += 1;
    // Pages that hold nothing and go on count as well, so a listing always ends.
    if (shapes.length + items.length > most || requests > most) throw new AthenaError("query", tooMany);
    for (const item of items) shapes.push(shape(item));
  }
  return shapes;
}

async function listCatalogs(scope: TreeScope): Promise<readonly Container[]> {
  const pages = pagesOf(scope, "ListDataCatalogs", {}, "DataCatalogsSummary");
  const listed = await everyOf(pages, MAX_CATALOGS, TOO_MANY_CATALOGS, (item) => ({
    name: nameIn(item, "CatalogName"),
    type: typeof item.Type === "string" ? item.Type : "",
  }));
  scope.catalogTypes.clear();
  for (const { name, type } of listed) scope.catalogTypes.set(name, type);
  return listed
    .map(({ name }) => ({
      path: [name],
      name,
      level: 0,
      ...(name === DEFAULT_CATALOG ? { isSessionDefault: true } : {}),
    }))
    .sort(byName);
}

/** Refuses a data source whose listing would run something. */
async function requireGlue(scope: TreeScope, catalog: string): Promise<void> {
  if (!scope.catalogTypes.has(catalog)) await listCatalogs(scope);
  const type = scope.catalogTypes.get(catalog);
  if (type === GLUE) return;
  if (type === undefined) {
    throw new AthenaError("query", "This data source is not in the account's list any more. Refresh the tree.");
  }
  throw new AthenaError(
    "query",
    'Listing this data source runs its Lambda function, which AWS bills, so Studio does not. Query it by name: "<data source>"."<database>"."<table>".',
  );
}

async function listDatabases(scope: TreeScope, catalog: string): Promise<readonly Container[]> {
  await requireGlue(scope, catalog);
  const pages = pagesOf(scope, "ListDatabases", { CatalogName: catalog }, "DatabaseList");
  const names = await everyOf(pages, MAX_DATABASES, TOO_MANY_DATABASES, (item) => nameIn(item, "Name"));
  const isDefault = (name: string) => catalog === DEFAULT_CATALOG && name === scope.database;
  return names
    .map((name) => ({
      path: [catalog, name],
      name,
      level: 1,
      ...(isDefault(name) ? { isSessionDefault: true } : {}),
    }))
    .sort(byName);
}

export function listContainers(scope: TreeScope, parent: readonly string[] = []): Promise<readonly Container[]> {
  const [catalog, ...rest] = parent;
  if (catalog === undefined) return listCatalogs(scope);
  if (rest.length > 0) throw refusedBeforeSend("A database holds no databases. Nothing was sent.");
  return listDatabases(scope, catalog);
}

function databaseOf(container: readonly string[]): TableScope {
  const [catalog, database, ...rest] = container;
  if (catalog === undefined || database === undefined || rest.length > 0) {
    throw refusedBeforeSend("A database is named by its data source and its name. Nothing was sent.");
  }
  return { CatalogName: catalog, DatabaseName: database };
}

export type Kind = "table" | "view";

/** A view as Athena's catalog marks one; every other type, and none, is a table. */
export const kindOf = ({ TableType }: JsonObject): Kind => (TableType === "VIRTUAL_VIEW" ? "view" : "table");

/** The names and kinds of a database's tables. Their columns are not asked for, since nothing here shows them. */
async function namesIn(scope: TreeScope, container: readonly string[]) {
  const database = databaseOf(container);
  await requireGlue(scope, database.CatalogName);
  const body = { ...database, AttributesToGet: ["NAME", "TABLE_TYPE"] };
  return everyOf(
    pagesOf(scope, "ListTableMetadata", body, "TableMetadataList"),
    MAX_TABLES,
    TOO_MANY_TABLES,
    (item) => ({ name: nameIn(item, "Name"), kind: kindOf(item) }),
  );
}

export async function countObjects(
  scope: TreeScope,
  container: readonly string[],
): Promise<Readonly<Record<Kind, KindCount>>> {
  try {
    const listed = await namesIn(scope, container);
    const views = listed.filter(({ kind }) => kind === "view").length;
    return { table: { count: listed.length - views }, view: { count: views } };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    const unavailable = { unavailable: error.message };
    return { table: unavailable, view: unavailable };
  }
}

export async function listObjects(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const listed = await namesIn(scope, container);
  return listed
    .filter((each) => each.kind === kind)
    .map(({ name }) => ({ path: [...container, name], name, kind }))
    .sort(byName);
}

/** The columns of a table and then those it is partitioned by, whose values are part of its files' names. */
function detailOf(container: readonly string[], table: JsonObject): ObjectDetail & { readonly name: string } {
  const name = nameIn(table, "Name");
  const described = [table.Columns, table.PartitionKeys].flatMap((list) => (Array.isArray(list) ? list : []));
  if (described.length > MAX_COLUMNS) throw new AthenaError("byte-budget-refusal", TOO_MANY_COLUMNS);
  if (!described.every(isObject)) throw notAthena();
  return {
    name,
    path: [...container, name],
    columns: described.map((column): ColumnSchema => ({
      name: nameIn(column, "Name"),
      type: typeof column.Type === "string" ? column.Type : "",
      nullable: true,
      isPrimary: false,
    })),
    indexes: [],
    foreignKeys: [],
  };
}

const withoutName = ({ name: _name, ...detail }: ReturnType<typeof detailOf>): ObjectDetail => detail;

/** What the catalog says of the one table `path` names. */
export async function describeTable(scope: TreeScope, path: readonly string[]): Promise<JsonObject> {
  const [catalog, database, name, ...rest] = path;
  if (catalog === undefined || database === undefined || name === undefined || rest.length > 0) {
    throw refusedBeforeSend("A table is named by its data source, its database and its name. Nothing was sent.");
  }
  await requireGlue(scope, catalog);
  const { body } = await scope.send({
    operation: "GetTableMetadata",
    body: { CatalogName: catalog, DatabaseName: database, TableName: name, WorkGroup: scope.workgroup },
  });
  const { TableMetadata: table } = body;
  if (!isObject(table)) throw notAthena();
  return table;
}

export async function describeOne(scope: TreeScope, path: readonly string[]): Promise<ObjectDetail> {
  return { ...withoutName(detailOf(path.slice(0, 2), await describeTable(scope, path))), path };
}

/** The tables of one kind with their columns, which a listing holds, so that no table is asked for by itself. */
export async function describeAll(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
  limit = MAX_TABLES,
): Promise<ObjectDetailBatch> {
  const database = databaseOf(container);
  await requireGlue(scope, database.CatalogName);
  const details: ReturnType<typeof detailOf>[] = [];
  let [bytes, listed, requests] = [0, 0, 0];
  let cut = false;
  for await (const page of pagesOf(scope, "ListTableMetadata", { ...database }, "TableMetadataList")) {
    bytes += page.bytes;
    listed += page.items.length;
    requests += 1;
    const ofKind = page.items.filter((item) => kindOf(item) === kind);
    const room = limit - details.length;
    const isOver = bytes > MAX_DESCRIBED_MIB * 1_048_576 || listed > MAX_TABLES || requests > MAX_TABLES;
    if (!isOver) details.push(...ofKind.slice(0, room).map((item) => detailOf(container, item)));
    cut = isOver || ofKind.length > room;
    if (cut) break;
  }
  const reason = `The first ${many(details.length)} that Athena listed are described.`;
  return {
    details: details.sort(byName).map(withoutName),
    ...(cut ? { truncated: { limit: details.length, reason } } : {}),
  };
}
