/**
 * The tree of a connection: its databases, their tables, views and functions, the columns of a relation, and the
 * statement the server writes for an object.
 *
 * Databases, relations and columns come from the service's own catalog calls, whose patterns read `_` and `%` as
 * wildcards: each name is escaped, and what comes back is held to the exact name all the same. Answers are read by
 * their places, since the products do not name every column alike.
 */
import {
  type ColumnSchema,
  type Container,
  type DatabaseObject,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { HiveError, MalformedError } from "./errors";
import { catalogRows, ReadBudget, statementRows } from "./operation";
import type { Product } from "./product";
import type { Session } from "./session";
import { getColumns, getSchemas, getTables } from "./thrift/messages";

/** The most names one listing answers. */
export const MAX_LISTED = 50_000;
/** The most objects `describeMany` answers. */
export const MAX_DESCRIBED = 2_000;
/** Impala's database of its built-in functions, which nobody can change. */
const IMPALA_BUILTINS = "_impala_builtins";

/** What a read of the catalog runs with. */
export interface Catalog {
  readonly session: Session;
  readonly product: Product;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly budget: ReadBudget;
  /** The connection's database, the one a statement's plain names are in. */
  readonly database: string;
}

/** `name` as a pattern that matches it alone. */
export function exactly(name: string): string {
  return name.replaceAll(/[\\_%]/g, String.raw`\$&`);
}

/** `name` as a name in a statement. */
export function identifier(name: string): string {
  return `\`${name.replaceAll("`", "``")}\``;
}

/** `text` as a string in a statement. */
function literal(text: string): string {
  return `'${text.replaceAll(/[\\']/g, String.raw`\$&`)}'`;
}

function text(row: readonly unknown[], at: number): string {
  const value = row[at];
  if (typeof value !== "string") throw new MalformedError();
  return value;
}

/** What `pick` reads of each row, where it reads something. */
async function listed<T>(
  rows: AsyncIterable<readonly unknown[][]>,
  pick: (row: readonly unknown[]) => T | undefined,
): Promise<T[]> {
  const found: T[] = [];
  for await (const batch of rows) {
    for (const row of batch) {
      const picked = pick(row);
      if (picked === undefined) continue;
      if (found.length === MAX_LISTED) {
        throw new HiveError("query", `This list holds more than ${MAX_LISTED} names, which is more than Studio reads.`);
      }
      found.push(picked);
    }
  }
  return found;
}

function missing(path: readonly string[]): HiveError {
  return new HiveError("query", `The server has no ${path.join(".")}.`);
}

/** Whether the server has the database, which a session does not tell on every product. */
export async function hasDatabase(session: Session, database: string, signal: AbortSignal): Promise<boolean> {
  const wanted = database.toLowerCase();
  const found = await listed(
    catalogRows(session, getSchemas(session.handle, exactly(wanted)), signal, new ReadBudget()),
    (row) => (text(row, 0).toLowerCase() === wanted ? wanted : undefined),
  );
  return found.length > 0;
}

export async function listContainers({ session, signal, budget, database }: Catalog): Promise<readonly Container[]> {
  const names = await listed(catalogRows(session, getSchemas(session.handle, "%"), signal, budget), (row) =>
    text(row, 0),
  );
  return names
    .filter((name) => name !== IMPALA_BUILTINS)
    .map((name) => ({
      path: [name],
      name,
      level: 0,
      ...(name.toLowerCase() === database.toLowerCase() ? { isSessionDefault: true } : {}),
    }));
}

/** The kind of a relation by the word GetTables says of it. */
function relationKind(product: Product, word: string): string {
  if (word === "VIEW") return "view";
  if (word === "MATERIALIZED_VIEW") return product.id === "impala" ? "view" : "materialized_view";
  return "table";
}

async function relations(
  { session, product, signal, budget }: Catalog,
  database: string,
): Promise<readonly DatabaseObject[]> {
  return listed(catalogRows(session, getTables(session.handle, exactly(database)), signal, budget), (row) => {
    if (text(row, 1) !== database) return undefined;
    const name = text(row, 2);
    return { path: [database, name], name, kind: relationKind(product, text(row, 3)) };
  });
}

/** The functions somebody made in a database. On Impala a name is a signature, since functions share names. */
async function functions(
  { session, product, signal, deadline, budget }: Catalog,
  database: string,
): Promise<readonly DatabaseObject[]> {
  const statements = {
    hive: `SHOW FUNCTIONS LIKE ${literal(`${database}.%`)}`,
    spark: `SHOW USER FUNCTIONS IN ${identifier(database)}`,
    impala: `SHOW FUNCTIONS IN ${identifier(database)}`,
  };
  const names = {
    hive: (row: readonly unknown[]) => after(text(row, 0), `${database}.`),
    // Kyuubi's own functions are listed beside the database's, without a database in front.
    spark: (row: readonly unknown[]) => after(text(row, 0).replace(/^[^.]*\.(?=.*\.)/, ""), `${database}.`),
    impala: (row: readonly unknown[]) => text(row, 1),
  };
  return listed(statementRows(session, statements[product.id], deadline, signal, budget), (row) => {
    const name = names[product.id](row);
    return name === undefined ? undefined : { path: [database, name], name, kind: "function" };
  });
}

function after(name: string, front: string): string | undefined {
  return name.startsWith(front) ? name.slice(front.length) : undefined;
}

function containerOf(path: readonly string[]): string {
  const [database, ...rest] = path;
  if (database === undefined || rest.length > 0) throw missing(path);
  return database;
}

function objectOf(path: readonly string[]): readonly [database: string, name: string] {
  const [database, name, ...rest] = path;
  if (database === undefined || name === undefined || rest.length > 0) throw missing(path);
  return [database, name];
}

export async function countObjects(
  catalog: Catalog,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const database = containerOf(container);
  const found = await relations(catalog, database);
  const count = (kind: string): KindCount => ({ count: found.filter((object) => object.kind === kind).length });
  return {
    table: count("table"),
    view: count("view"),
    ...(catalog.product.id === "impala" ? {} : { materialized_view: count("materialized_view") }),
    function: await functionCount(catalog, database),
  };
}

/** The count of functions, or the server's sentence where the user may not list them: the relations still show. */
async function functionCount(catalog: Catalog, database: string): Promise<KindCount> {
  try {
    return { count: (await functions(catalog, database)).length };
  } catch (error) {
    if (error instanceof HiveError && error.kind === "permission") return { unavailable: error.message };
    throw error;
  }
}

export async function listObjects(
  catalog: Catalog,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const database = containerOf(container);
  if (kind === "function") return functions(catalog, database);
  return (await relations(catalog, database)).filter((object) => object.kind === kind);
}

/** The types whose name GetColumns answers without their size on Hive and Impala. */
function columnType(row: readonly unknown[]): string {
  const name = text(row, 5);
  const [size, digits] = [row[6], row[8]];
  if (name === "DECIMAL" && typeof size === "number") return `DECIMAL(${size},${Number(digits ?? 0)})`;
  if ((name === "VARCHAR" || name === "CHAR") && typeof size === "number") return `${name}(${size})`;
  return name;
}

function columnOf(row: readonly unknown[]): ColumnSchema {
  // A key in these servers is a statement nobody checks, so no column is said to identify a row.
  return { name: text(row, 3), type: columnType(row), nullable: row[10] !== 0, isPrimary: false };
}

function detailOf(path: readonly string[], columns: readonly ColumnSchema[]): ObjectDetail {
  return { path, columns, indexes: [], foreignKeys: [] };
}

/**
 * The columns of one relation, in the order they come in, which is the order `SELECT *` answers: a partition's are
 * last.
 */
async function columnsOf(
  { session, signal, budget }: Catalog,
  database: string,
  name: string,
): Promise<readonly ColumnSchema[]> {
  const call = getColumns(session.handle, exactly(database), exactly(name));
  return listed(catalogRows(session, call, signal, budget), (row) =>
    text(row, 1) === database && text(row, 2) === name ? columnOf(row) : undefined,
  );
}

export async function describeObject(catalog: Catalog, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const [database, name] = objectOf(path);
  if (kind === "function") return detailOf(path, []);
  const columns = await columnsOf(catalog, database, name);
  if (columns.length === 0) throw missing(path);
  return detailOf(path, columns);
}

export async function describeObjects(
  catalog: Catalog,
  container: readonly string[],
  kind: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const database = containerOf(container);
  const objects = await listObjects(catalog, container, kind);
  const most = Math.min(limit, MAX_DESCRIBED);
  const names = objects.slice(0, most).map(({ name }) => name);
  const columns =
    kind === "function" ? new Map(names.map((name) => [name, []])) : await readColumns(catalog, database, names);
  const refused = names.length - columns.size;
  const cut = [
    ...(objects.length > most ? [`Only the first ${most} of ${objects.length} are described.`] : []),
    ...(refused > 0 ? [`The server refuses this user the columns of ${refused} of ${names.length}.`] : []),
  ];
  return {
    details: Array.from(columns, ([name, each]) => detailOf([database, name], each)),
    ...(cut.length > 0 ? { truncated: { limit: columns.size, reason: cut.join(" ") } } : {}),
  };
}

type ColumnsByName = ReadonlyMap<string, readonly ColumnSchema[]>;

/** The columns of the relations `names`, without those the server refuses this user. */
async function readColumns(catalog: Catalog, database: string, names: readonly string[]): Promise<ColumnsByName> {
  if (names.length === 0) return new Map();
  try {
    return await readTogether(catalog, database, names);
  } catch (error) {
    if (!isRefused(error)) throw error;
    // Hive refuses the read of a whole database for one relation the user may not read.
    return readEach(catalog, database, names, error);
  }
}

const isRefused = (error: unknown): boolean => error instanceof HiveError && error.kind === "permission";

/** Reads a database's columns at once, and stops after the last relation of `names`. */
async function readTogether(
  { session, signal, budget }: Catalog,
  database: string,
  names: readonly string[],
): Promise<ColumnsByName> {
  const into = new Map(names.map((name) => [name, [] as ColumnSchema[]]));
  const unread = new Set(names);
  let current: string | undefined;
  const call = getColumns(session.handle, exactly(database), "%");
  for await (const batch of catalogRows(session, call, signal, budget)) {
    for (const row of batch) {
      if (text(row, 1) !== database) continue;
      const name = text(row, 2);
      // The rows of a relation come together, so the next relation's say that it is whole.
      if (name !== current && unread.size === 0) return into;
      current = name;
      unread.delete(name);
      into.get(name)?.push(columnOf(row));
    }
  }
  return into;
}

/** Reads one relation after another and leaves out the refused. @throws `refusal` Where every one is refused. */
async function readEach(
  catalog: Catalog,
  database: string,
  names: readonly string[],
  refusal: unknown,
): Promise<ColumnsByName> {
  const into = new Map<string, readonly ColumnSchema[]>();
  for (const name of names) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one read follows another on the catalog's session.
      into.set(name, await columnsOf(catalog, database, name));
    } catch (error) {
      if (!isRefused(error)) throw error;
    }
  }
  if (into.size === 0) throw refusal;
  return into;
}

export async function readSource(
  { session, signal, deadline, budget }: Catalog,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const [database, name] = objectOf(path);
  const isFunction = kind === "function";
  // A function's name in the tree is its signature, and the statement takes the name alone.
  const plain = isFunction ? name.replace(/\([^()]*\)$/, "") : name;
  const statement = `SHOW CREATE ${isFunction ? "FUNCTION" : "TABLE"} ${identifier(database)}.${identifier(plain)}`;
  const lines = await listed(statementRows(session, statement, deadline, signal, budget), (row) => text(row, 0));
  const whole = lines.join("\n");
  if (whole.trim() === "") throw missing(path);
  const cut = whole.length > SOURCE_CHARACTER_LIMIT;
  return {
    path,
    kind,
    parts: [
      {
        id: "ddl",
        label: "DDL",
        text: cut ? whole.slice(0, SOURCE_CHARACTER_LIMIT) : whole,
        language: "sql",
        form: "complete",
        origin: "regenerated",
        ...(cut
          ? {
              truncated: {
                limit: SOURCE_CHARACTER_LIMIT,
                reason: `The server's statement is longer than ${SOURCE_CHARACTER_LIMIT} characters.`,
              },
            }
          : {}),
      },
    ],
  };
}
