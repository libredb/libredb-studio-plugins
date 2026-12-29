/**
 * The tree: the schemas of PostgreSQL's dialect, and the objects of each kind with their columns, indexes and foreign
 * keys, from the catalog alone. GoogleSQL's default schema has no name a statement could write, so there the tree has
 * no schemas and an object of a named one is called `schema.name`: a name of Spanner's holds no dot.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  ForeignKeySchema,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  ObjectSourceDocument,
} from "@libredb/provider-sdk/calls";
import { CATALOG } from "./catalog";
import type { Dialect } from "./connection-options";
import { type Address, type ForeignKeyClause, foreignKeysIn, statementsOf } from "./ddl-source";
import { refusedBeforeSend, SpannerError } from "./errors";
import { CODE } from "./refusals";
import { type ReadScope, readRows, textOf } from "./reads";

export interface TreeScope extends ReadScope {
  readonly dialect: Dialect;
  readonly databaseName: string;
}

const MAX_SCHEMAS = 1_000;
const MAX_OBJECTS = 10_000;
const MAX_DESCRIBED = 2_000;
const MAX_DESCRIBED_BYTES = 33_554_432;
const MAX_DDL_CHARACTERS = 33_554_432;

const many = (count: number): string => count.toLocaleString("en-US");

export const OBJECT_SENTENCES = Object.freeze({
  schemas: `This database has more than ${many(MAX_SCHEMAS)} schemas, more than the tree lists.`,
  objects: (plural: string) => `This database has more than ${many(MAX_OBJECTS)} ${plural}, more than the tree lists.`,
  noCatalog: (table: string) => `This Spanner has no INFORMATION_SCHEMA.${table}.`,
  ddl: "This credential may not read the schema (spanner.databases.getDdl).",
  largeDdl: "The schema of this database is larger than 32 MiB, more than the package reads.",
  notThere: "The schema of this database does not hold this object any more. Refresh the tree.",
  described: (count: number) => `The first ${many(count)} by name are described.`,
});
const S = OBJECT_SENTENCES;

type ListedKind = "table" | "view" | "property-graph" | "change-stream" | "sequence" | "model" | "function";

interface KindRead {
  readonly plural: string;
  /** The catalog's table, for the sentence where it is not there. */
  readonly table: string;
  readonly sql: (dialect: Dialect) => string | undefined;
  readonly type?: string;
}

const KINDS: Readonly<Record<ListedKind, KindRead>> = Object.freeze({
  table: { plural: "tables", table: "TABLES", sql: (d) => CATALOG[d].relations, type: "BASE TABLE" },
  view: { plural: "views", table: "TABLES", sql: (d) => CATALOG[d].relations, type: "VIEW" },
  "property-graph": { plural: "property graphs", table: "PROPERTY_GRAPHS", sql: (d) => CATALOG[d].graphs },
  "change-stream": { plural: "change streams", table: "CHANGE_STREAMS", sql: (d) => CATALOG[d].changeStreams },
  sequence: { plural: "sequences", table: "SEQUENCES", sql: (d) => CATALOG[d].sequences },
  model: { plural: "models", table: "MODELS", sql: (d) => CATALOG[d].models },
  function: { plural: "functions", table: "ROUTINES", sql: (d) => CATALOG[d].functions },
});

/** The kinds a dialect's tree has. */
export const kindsOf = (dialect: Dialect): readonly ListedKind[] =>
  (Object.keys(KINDS) as ListedKind[]).filter((kind) => KINDS[kind].sql(dialect) !== undefined);

function kindRead(dialect: Dialect, kind: string): KindRead & { readonly text: string } {
  const read = Object.hasOwn(KINDS, kind) ? KINDS[kind as ListedKind] : undefined;
  const text = read?.sql(dialect);
  if (read === undefined || text === undefined)
    throw refusedBeforeSend("This tree has no such kind. Nothing was sent.");
  return { ...read, text };
}

/** The parameters of a statement, by the names its dialect gives them. */
function paramsOf(
  dialect: Dialect,
  given: { readonly type?: string | undefined; readonly schema?: string | null; readonly name?: string | null },
): Readonly<Record<string, string | null>> {
  const { type, schema, name } = given;
  const stated: readonly (readonly [string, string | null | undefined])[] = [
    ["type", type],
    ["schema", schema],
    ["name", name],
  ];
  const present = stated.flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const]));
  return Object.fromEntries(present.map(([key, value], at) => [dialect === "g" ? key : `p${at + 1}`, value]));
}

function schemaOf(dialect: Dialect, container: readonly string[]): string {
  const [schema, ...rest] = container;
  if (dialect === "g" ? schema !== undefined : schema === undefined || rest.length > 0) {
    throw refusedBeforeSend("This tree has no such schema. Nothing was sent.");
  }
  return schema ?? "";
}

/** An object's path in the tree. */
function pathOf(dialect: Dialect, { schema, name }: Address): readonly string[] {
  if (dialect === "p") return [schema, name];
  return [schema === "" ? name : `${schema}.${name}`];
}

function addressOf(dialect: Dialect, path: readonly string[]): Address {
  const [first, second, ...rest] = path;
  if (dialect === "p") {
    if (first === undefined || second === undefined || rest.length > 0) {
      throw refusedBeforeSend("An object is named by its schema and its name. Nothing was sent.");
    }
    return { schema: first, name: second };
  }
  if (first === undefined || second !== undefined) {
    throw refusedBeforeSend("An object is named by its name alone. Nothing was sent.");
  }
  const dot = first.indexOf(".");
  return dot === -1 ? { schema: "", name: first } : { schema: first.slice(0, dot), name: first.slice(dot + 1) };
}

/** Whether the server has no table of this name in its catalog. */
export function isMissingTable(error: unknown): error is SpannerError {
  return (
    error instanceof SpannerError &&
    error.facts.code === CODE.INVALID_ARGUMENT &&
    /^Table not found|does not exist/i.test(error.message)
  );
}

export async function listContainers(scope: TreeScope, parent?: readonly string[]): Promise<readonly Container[]> {
  const { schemas } = CATALOG[scope.dialect];
  if (schemas === undefined || (parent !== undefined && parent.length > 0)) return [];
  const rows = await readRows(scope, schemas);
  if (rows.length > MAX_SCHEMAS) throw new SpannerError("query", S.schemas);
  return rows.map(([value]): Container => {
    const name = textOf(value);
    const schema = { path: [name], name, level: 0 };
    return name === "public" ? Object.assign(schema, { isSessionDefault: true }) : schema;
  });
}

async function addressesOf(scope: TreeScope, container: readonly string[], kind: string): Promise<readonly Address[]> {
  const { dialect } = scope;
  const schema = schemaOf(dialect, container);
  const { text, type, table, plural } = kindRead(dialect, kind);
  const params = paramsOf(dialect, { type, ...(dialect === "p" ? { schema } : {}) });
  let rows: Awaited<ReturnType<typeof readRows>>;
  try {
    rows = await readRows(scope, text, params);
  } catch (error) {
    if (isMissingTable(error)) throw new SpannerError("query", S.noCatalog(table), error.facts);
    throw error;
  }
  if (rows.length > MAX_OBJECTS) throw new SpannerError("query", S.objects(plural));
  return rows.map(([of, name]) => ({ schema: textOf(of), name: textOf(name) }));
}

export async function countObjects(
  scope: TreeScope,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const counted = await Promise.all(
    kindsOf(scope.dialect).map(async (kind): Promise<[string, KindCount]> => {
      try {
        return [kind, { count: (await addressesOf(scope, container, kind)).length }];
      } catch (error) {
        // What the server says of this one kind; a lost connection is the whole call's.
        if (error instanceof SpannerError && (error.kind === "query" || error.kind === "permission")) {
          return [kind, { unavailable: error.message }];
        }
        throw error;
      }
    }),
  );
  return Object.fromEntries(counted);
}

export async function listObjects(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  return (await addressesOf(scope, container, kind)).map((address) => {
    const path = pathOf(scope.dialect, address);
    return { path, name: path.at(-1) as string, kind };
  });
}

/** What a table's rows of the three reads are gathered under. */
const keyOf = (schema: unknown, name: unknown): string => JSON.stringify([textOf(schema), textOf(name)]);
function append(rows: Map<string, (readonly unknown[])[]>, key: string, row: readonly unknown[]): void {
  const held = rows.get(key);
  if (held === undefined) rows.set(key, [row]);
  else held.push(row);
}
const isYes = (value: unknown): boolean => value === true || value === "YES";

function columnOf(row: readonly unknown[], keys: ReadonlySet<string>): ColumnSchema {
  const [, , name, type, nullable, defaultValue, generated] = row;
  const expression = textOf(generated) || textOf(defaultValue);
  return {
    name: textOf(name),
    type: textOf(type),
    nullable: nullable === "YES",
    isPrimary: keys.has(textOf(name)),
    ...(expression === "" ? {} : { defaultExpression: expression }),
  };
}

function indexesOf(rows: readonly (readonly unknown[])[]): readonly IndexSchema[] {
  const indexes = new Map<string, IndexSchema>();
  for (const [, , value, type, unique, managed, column] of rows) {
    const name = textOf(value);
    const constraint = type === "PRIMARY_KEY" ? "primary-key" : isYes(managed) ? "foreign-key" : undefined;
    const index = indexes.get(name) ?? {
      name,
      columns: [],
      // Of a search or a vector index the catalog's word says nothing about rows.
      unique: isYes(unique) && (type === "PRIMARY_KEY" || type === "INDEX"),
      ...(constraint === undefined ? {} : { constraint }),
    };
    index.columns.push(textOf(column));
    indexes.set(name, index);
  }
  return [...indexes.values()];
}

/** The clause of the DDL that is the key `name` of `columns` to the table `target`. */
function clauseOf(
  clauses: readonly ForeignKeyClause[],
  name: string,
  target: Address,
  columns: readonly string[],
  dialect: Dialect,
) {
  const plain = (text: string): string => (dialect === "g" ? text.toLowerCase() : text);
  const wanted = columns.map(plain).sort().join("\n");
  const same = clauses.filter(
    ({ target: { schema, name: table }, pairs }) =>
      plain(schema) === plain(target.schema) &&
      plain(table) === plain(target.name) &&
      pairs
        .map(({ column }) => plain(column))
        .sort()
        .join("\n") === wanted,
  );
  return (
    same.find((clause) => clause.name !== undefined && plain(clause.name) === plain(name)) ??
    // A key without a name in the DDL has one of the server's making in the catalog.
    (same.length === 1 && same[0]?.name === undefined ? same[0] : undefined)
  );
}

/** The keys the DDL states, or nothing where the credential may not read it. */
type StatedKeys = () => Promise<ReturnType<typeof foreignKeysIn> | undefined>;

async function foreignKeysFrom(
  rows: readonly (readonly unknown[])[],
  dialect: Dialect,
  statedKeys: StatedKeys,
): Promise<readonly ForeignKeySchema[]> {
  const keys = new Map<string, (readonly unknown[])[]>();
  for (const row of rows) {
    const name = textOf(row[6]);
    append(keys, name, row);
  }
  const answered: ForeignKeySchema[] = [];
  for (const [name, columns] of keys) {
    const [schema, table, , toSchema, toTable] = columns[0] as readonly unknown[];
    const target = { schema: textOf(toSchema), name: textOf(toTable) };
    const referencedPath = pathOf(dialect, target);
    const pair = (columnName: string, referencedColumn: string): ForeignKeySchema => ({
      columnName,
      referencedTable: referencedPath.join("."),
      referencedPath,
      referencedColumn,
    });
    if (columns.length === 1) {
      answered.push(pair(textOf(columns[0]?.[2]), textOf(columns[0]?.[5])));
      continue;
    }
    // The DDL states the pairs of a key of several columns in the order of the key; without it the key is left out.
    // oxlint-disable-next-line no-await-in-loop -- the DDL is asked for once and only where such a key is met.
    const stated = await statedKeys();
    if (stated === undefined) continue;
    const clauses = stated({ schema: textOf(schema), name: textOf(table) });
    const clause = clauseOf(
      clauses,
      name,
      target,
      columns.map((row) => textOf(row[2])),
      dialect,
    );
    for (const { column, referenced } of clause?.pairs ?? []) answered.push(pair(column, referenced));
  }
  return answered;
}

async function readDdl({ client, databaseName, time }: TreeScope): Promise<readonly string[]> {
  const { statements } = await client.call("GetDatabaseDdl", { database: databaseName }, time);
  if (statements.reduce((sum, { length }) => sum + length, 0) > MAX_DDL_CHARACTERS) {
    throw new SpannerError("byte-budget-refusal", S.largeDdl);
  }
  return statements;
}

/** The keys of the DDL, which is asked for and read at most once. */
function onceStated(scope: TreeScope): StatedKeys {
  let asked: ReturnType<StatedKeys> | undefined;
  return () =>
    (asked ??= readDdl(scope).then(
      (statements) => foreignKeysIn(statements, scope.dialect),
      (error: unknown) => {
        if (error instanceof SpannerError && error.kind === "permission") return undefined;
        throw error;
      },
    ));
}

const isRelation = (kind: string): kind is "table" | "view" => kind === "table" || kind === "view";

/** The details of the relations the three reads answer for, in the order of their columns. */
async function detailsFor(
  scope: TreeScope,
  kind: "table" | "view",
  of: { readonly schema: string | null; readonly name: string | null },
  most: number,
): Promise<ObjectDetailBatch> {
  const { dialect, budget } = scope;
  const catalog = CATALOG[dialect];
  const columns = new Map<string, (readonly unknown[])[]>();
  const from = budget.taken;
  let isCut = false;
  // A read stops before the object that passes a bound, so each one answered is whole.
  await readRows(scope, catalog.columns, paramsOf(dialect, { type: KINDS[kind].type, ...of }), (row) => {
    const key = keyOf(row[0], row[1]);
    const held = columns.get(key);
    if (held !== undefined) held.push(row);
    else if (columns.size === most || budget.taken - from > MAX_DESCRIBED_BYTES) isCut = true;
    else columns.set(key, [row]);
    return !isCut;
  });
  const gather = async (sql: string): Promise<ReadonlyMap<string, readonly (readonly unknown[])[]>> => {
    const gathered = new Map<string, (readonly unknown[])[]>();
    if (kind === "view" || columns.size === 0) return gathered;
    await readRows(scope, sql, paramsOf(dialect, of), (row) => {
      const key = keyOf(row[0], row[1]);
      if (columns.has(key)) append(gathered, key, row);
      return true;
    });
    return gathered;
  };
  const indexes = await gather(catalog.indexes);
  const foreignKeys = await gather(catalog.foreignKeys);
  const statedKeys = onceStated(scope);
  const details: ObjectDetail[] = [];
  for (const [key, rows] of columns) {
    const [schema, name] = JSON.parse(key) as [string, string];
    const own = indexesOf(indexes.get(key) ?? []);
    const keys = new Set(own.find(({ constraint }) => constraint === "primary-key")?.columns);
    details.push({
      path: pathOf(dialect, { schema, name }),
      columns: rows.map((row) => columnOf(row, keys)),
      indexes: own,
      // oxlint-disable-next-line no-await-in-loop -- waits for the DDL alone, which is asked for once.
      foreignKeys: await foreignKeysFrom(foreignKeys.get(key) ?? [], dialect, statedKeys),
    });
  }
  return {
    details,
    ...(isCut ? { truncated: { limit: details.length, reason: S.described(details.length) } } : {}),
  };
}

export async function describeOne(scope: TreeScope, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const address = addressOf(scope.dialect, path);
  if (!isRelation(kind)) return { path, columns: [], indexes: [], foreignKeys: [] };
  const { details } = await detailsFor(scope, kind, address, 1);
  const [detail] = details;
  if (detail === undefined) throw new SpannerError("query", S.notThere);
  return { ...detail, path };
}

export async function describeAll(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const schema = schemaOf(scope.dialect, container);
  if (!isRelation(kind)) return { details: [] };
  const of = { schema: scope.dialect === "p" ? schema : null, name: null };
  return detailsFor(scope, kind, of, Math.min(limit, MAX_DESCRIBED));
}

export async function readSource(
  scope: TreeScope,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const address = addressOf(scope.dialect, path);
  kindRead(scope.dialect, kind);
  const part = { id: "ddl", label: "DDL" };
  let statements: readonly string[];
  try {
    statements = statementsOf(await readDdl(scope), kind, address, scope.dialect);
  } catch (error) {
    if (!(error instanceof SpannerError) || error.kind !== "permission") throw error;
    return { path, kind, parts: [{ ...part, unavailable: S.ddl }] };
  }
  if (statements.length === 0) return { path, kind, parts: [{ ...part, unavailable: S.notThere }] };
  const text = `${statements.map((statement) => statement.trimEnd()).join(";\n\n")};`;
  return { path, kind, parts: [{ ...part, text, language: "sql", form: "complete", origin: "regenerated" }] };
}
