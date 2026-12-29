/**
 * The tree of a connection: its databases, their schemas, the objects of a schema by kind, the columns and foreign keys
 * of a relation, and the statement the server writes for an object.
 *
 * It is read with the server's SHOW commands, as AWS's own JDBC driver does. A name goes into one as a bound value, so
 * nothing in it needs a quote. The columns of an answer are found by their names, since the documents name them and say
 * nothing of their order staying as it is.
 */
import {
  type ColumnSchema,
  type Container,
  type DatabaseObject,
  type ForeignKeySchema,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { type Asking, ask, named } from "./ask";
import { MalformedError, RedshiftError } from "./errors";
import type { Session } from "./session";

/** The most databases or schemas, and the most objects of a schema, that are listed. */
export const MAX_CONTAINERS = 5_000;
export const MAX_LISTED = 50_000;
/** The most objects, and the most of their columns, that are described at once. */
export const MAX_DESCRIBED = 2_000;
export const MAX_DESCRIBED_COLUMNS = 100_000;
/** The most objects that are described one after another, where the view of all columns has none of them. */
export const MAX_DESCRIBED_SINGLY = 100;

/** What a read of the tree runs with. */
export interface Catalog extends Asking {
  /** The database the connection is in. */
  readonly database: string;
}

type Path = readonly string[];
type Row = (name: string) => string | undefined;

const RELATIONS = ["table", "external_table", "view", "late_binding_view", "materialized_view"] as const;
const ROUTINES = {
  function: { from: "SHOW FUNCTIONS FROM SCHEMA", name: "function_name" },
  procedure: { from: "SHOW PROCEDURES FROM SCHEMA", name: "procedure_name" },
} as const;

type RoutineKind = keyof typeof ROUTINES;

const isRelation = (kind: string): boolean => (RELATIONS as readonly string[]).includes(kind);
const isRoutine = (kind: string): kind is RoutineKind => Object.hasOwn(ROUTINES, kind);

/** The kind of a relation by the server's words for it, the finer one first. */
const KIND_OF_WORDS: Readonly<Record<string, string>> = {
  "REGULAR TABLE": "table",
  TABLE: "table",
  "EXTERNAL TABLE": "external_table",
  "ICEBERG TABLE": "external_table",
  "DATA CATALOG TABLE": "external_table",
  "REGULAR VIEW": "view",
  VIEW: "view",
  "LATE BINDING VIEW": "late_binding_view",
  "MATERIALIZED VIEW": "materialized_view",
  "ICEBERG MATERIALIZED VIEW": "materialized_view",
};

/** The kind of a relation. One the server has another word for is still listed, as what it is nearest to. */
export function kindOfRelation(type = "", subtype = ""): string {
  const words = [subtype, type].map((word) => word.trim().toUpperCase());
  for (const word of words) if (Object.hasOwn(KIND_OF_WORDS, word)) return KIND_OF_WORDS[word] as string;
  return words.join(" ").includes("VIEW") ? "view" : "table";
}

/** The sessions on which names keep their upper-case letters. */
const caseSensitive = new WeakSet<Session>();

/** The server reads a name in lower case unless it is told not to, once for each session. */
async function keepCase(catalog: Catalog, names: Path): Promise<void> {
  const { session } = catalog;
  if (caseSensitive.has(session) || !names.some((name) => /\p{Lu}/u.test(name))) return;
  await ask(catalog, { text: "SET enable_case_sensitive_identifier TO true", most: 0, tooMany: "" });
  caseSensitive.add(session);
}

/** Sends one SHOW command about `values` and reads its rows, `most` of them at the most. */
async function show(
  catalog: Catalog,
  command: string,
  values: Path,
  needed: readonly string[],
  most = MAX_LISTED,
): Promise<readonly Row[]> {
  await keepCase(catalog, values);
  const places = values.map((_, index) => `$${index + 1}`).join(".");
  const tooMany =
    most === MAX_LISTED
      ? "This schema holds more than 50,000 objects, the most the tree lists. Query SVV_ALL_TABLES in the editor."
      : `The server lists more than ${most} of these, the most the tree shows.`;
  const answer = await ask(catalog, {
    text: values.length === 0 ? command : `${command} ${places}`,
    values,
    most,
    tooMany,
  });
  return named(answer, command, needed);
}

/** Whether `error` is an answer about one object or one list, behind which the connection goes on. */
function isAnswer({ session, signal }: Catalog, error: unknown): error is RedshiftError {
  return error instanceof RedshiftError && session.usable && !signal.aborted;
}

function missing(path: Path): RedshiftError {
  return new RedshiftError("query", `${path.join(".")} does not exist, or this user may not see it.`);
}

function parts(path: Path, count: number): Path {
  if (path.length !== count) throw missing(path);
  return path;
}

const byCodePoint = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);
const isOfServer = (name: string): boolean => name.startsWith("pg_") || name === "information_schema";

export async function currentDatabase(asking: Asking): Promise<string> {
  const { rows } = await ask(asking, {
    text: "SELECT current_database()",
    most: 1,
    tooMany: "The server answered twice.",
  });
  const name = rows[0]?.[0];
  if (typeof name !== "string") throw new MalformedError();
  return name;
}

async function listContainers(catalog: Catalog, parent: Path = []): Promise<readonly Container[]> {
  if (parent.length > 1) throw missing(parent);
  const [database] = parent;
  const [command, column] =
    database === undefined ? ["SHOW DATABASES", "database_name"] : ["SHOW SCHEMAS FROM DATABASE", "schema_name"];
  const rows = await show(catalog, command, parent, [column], MAX_CONTAINERS);
  const own = database === undefined ? catalog.database : database === catalog.database ? "public" : undefined;
  return rows
    .flatMap((row) => row(column) ?? [])
    .toSorted((one, other) => Number(isOfServer(one)) - Number(isOfServer(other)) || byCodePoint(one, other))
    .map((name) => ({
      path: [...parent, name],
      name,
      level: parent.length,
      ...(name === own ? { isSessionDefault: true } : {}),
    }));
}

interface Listed {
  readonly name: string;
  readonly kind: string;
  /** The types of a routine's arguments. */
  readonly types?: string;
  /** The name of a routine without them. */
  readonly bare?: string;
}

async function listRelations(catalog: Catalog, container: Path): Promise<readonly Listed[]> {
  const rows = await show(catalog, "SHOW TABLES FROM SCHEMA", container, ["table_name"]);
  return rows.flatMap((row) => {
    const name = row("table_name");
    return name === undefined ? [] : [{ name, kind: kindOfRelation(row("table_type"), row("table_subtype")) }];
  });
}

/** The routines of a schema. One name can stand for several, so the types of the arguments are a part of it. */
async function listRoutines(catalog: Catalog, container: Path, kind: RoutineKind): Promise<readonly Listed[]> {
  const { from, name: column } = ROUTINES[kind];
  const rows = await show(catalog, from, container, [column]);
  return rows.flatMap((row) => {
    const bare = row(column);
    const types = row("argument_list") ?? "";
    return bare === undefined ? [] : [{ name: `${bare}(${types})`, kind, bare, types }];
  });
}

async function list(catalog: Catalog, container: Path, kind: string): Promise<readonly Listed[]> {
  parts(container, 2);
  if (!isRelation(kind) && !isRoutine(kind)) {
    throw new RedshiftError("query", "Redshift has no objects of this kind.");
  }
  const listed = isRoutine(kind)
    ? await listRoutines(catalog, container, kind)
    : (await listRelations(catalog, container)).filter((each) => each.kind === kind);
  return listed.toSorted((one, other) => byCodePoint(one.name, other.name));
}

async function countObjects(catalog: Catalog, container: Path): Promise<Readonly<Record<string, KindCount>>> {
  parts(container, 2);
  const counts: Record<string, KindCount> = {};
  const count = async (kinds: readonly string[], read: () => Promise<readonly Listed[]>): Promise<void> => {
    try {
      const found = new Map(kinds.map((kind) => [kind, 0]));
      for (const { kind } of await read()) found.set(kind, (found.get(kind) ?? 0) + 1);
      for (const [kind, number] of found) counts[kind] = { count: number };
    } catch (error) {
      if (!isAnswer(catalog, error)) throw error;
      for (const kind of kinds) counts[kind] = { unavailable: error.message };
    }
  };
  await count(RELATIONS, () => listRelations(catalog, container));
  await count(["function"], () => listRoutines(catalog, container, "function"));
  await count(["procedure"], () => listRoutines(catalog, container, "procedure"));
  return counts;
}

const SIZED = /^(?:char|bpchar|nchar|varchar|nvarchar|varbyte|varbinary|binary)|^character|^binary varying/i;
const EXACT = /^(?:numeric|decimal)$/i;

function typeOf(row: Row): string {
  const type = row("data_type") ?? "";
  const [length, precision] = [row("character_maximum_length"), row("numeric_precision")];
  if (type.includes("(")) return type;
  if (length !== undefined && SIZED.test(type)) return `${type}(${length})`;
  return precision !== undefined && EXACT.test(type) ? `${type}(${precision},${row("numeric_scale") ?? 0})` : type;
}

/**
 * One column. None is said to be of a primary key: the server does not enforce one, and Studio takes such a column for
 * what tells one row from another.
 */
function columnOf(row: Row): ColumnSchema {
  const defaultValue = row("column_default");
  return {
    name: row("column_name") ?? "",
    type: typeOf(row),
    nullable: row("is_nullable")?.toUpperCase() !== "NO",
    isPrimary: false,
    ...(defaultValue === undefined ? {} : { defaultValue }),
  };
}

const COLUMN_NAMES = ["column_name", "data_type"];
const byPosition = (one: Row, other: Row): number =>
  Number(one("ordinal_position") ?? 0) - Number(other("ordinal_position") ?? 0);

async function columnsOf(catalog: Catalog, path: Path): Promise<readonly ColumnSchema[]> {
  const rows = await show(catalog, "SHOW COLUMNS FROM TABLE", path, COLUMN_NAMES);
  return rows.toSorted(byPosition).map(columnOf);
}

async function foreignKeysOf(catalog: Catalog, path: Path): Promise<readonly ForeignKeySchema[]> {
  const needed = ["fk_column_name", "pk_table_name", "pk_column_name"];
  const rows = await show(catalog, "SHOW CONSTRAINTS FOREIGN KEYS FROM TABLE", path, needed);
  const [database = "", ownSchema = ""] = path;
  const order = (row: Row): string => `${row("fk_name") ?? ""}\0${(row("key_seq") ?? "").padStart(6, "0")}`;
  return rows
    .toSorted((one, other) => byCodePoint(order(one), order(other)))
    .map((row) => {
      const [schema, table] = [row("pk_schema_name") ?? ownSchema, row("pk_table_name") ?? ""];
      return {
        columnName: row("fk_column_name") ?? "",
        referencedTable: schema === ownSchema ? table : `${schema}.${table}`,
        referencedPath: [row("pk_database_name") ?? database, schema, table],
        referencedColumn: row("pk_column_name") ?? "",
      };
    });
}

function detailOf(path: Path, columns: readonly ColumnSchema[], foreignKeys: readonly ForeignKeySchema[] = []) {
  return { path, columns, indexes: [], foreignKeys } satisfies ObjectDetail;
}

async function describeObject(catalog: Catalog, path: Path, kind: string): Promise<ObjectDetail> {
  parts(path, 3);
  if (!isRelation(kind)) return detailOf(path, []);
  const columns = await columnsOf(catalog, path);
  if (columns.length === 0) throw missing(path);
  if (kind !== "table") return detailOf(path, columns);
  try {
    return detailOf(path, columns, await foreignKeysOf(catalog, path));
  } catch (error) {
    // The columns are what the reader came for.
    if (!isAnswer(catalog, error)) throw error;
    return detailOf(path, columns);
  }
}

const ALL_COLUMNS = `SELECT table_name, column_name, ordinal_position, data_type, character_maximum_length, numeric_precision, numeric_scale, is_nullable, column_default
FROM svv_all_columns
WHERE database_name = $1 AND schema_name = $2
ORDER BY table_name, ordinal_position
LIMIT ${MAX_DESCRIBED_COLUMNS + 1}`;

async function describeObjects(
  catalog: Catalog,
  container: Path,
  kind: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const listed = await list(catalog, container, kind);
  const most = Math.min(limit, MAX_DESCRIBED);
  const names = listed.slice(0, most).map(({ name }) => name);
  const of = (what: number, reason: string): ObjectDetailBatch["truncated"] => ({ limit: what, reason });
  const cut =
    listed.length > most ? of(most, `Only the first ${most} of ${listed.length} objects are described.`) : undefined;
  if (!isRelation(kind) || names.length === 0) {
    return batchOf(
      names.map((name) => detailOf([...container, name], [])),
      cut,
    );
  }
  const answer = await ask(catalog, {
    text: ALL_COLUMNS,
    values: container,
    most: MAX_DESCRIBED_COLUMNS + 1,
    tooMany: "The server sent more rows than it was asked for.",
  });
  const rows = named(answer, "SVV_ALL_COLUMNS", ["table_name", ...COLUMN_NAMES]);
  if (rows.length === 0) return describeSingly(catalog, container, names, cut);
  const found = new Map<string, Row[]>(names.map((name) => [name, []]));
  for (const row of rows) found.get(row("table_name") ?? "")?.push(row);
  const isFull = rows.length > MAX_DESCRIBED_COLUMNS;
  // The last one may have columns behind the bound.
  if (isFull) found.delete(rows.at(-1)?.("table_name") ?? "");
  const details = [...found].flatMap(([name, columns]) =>
    columns.length === 0 ? [] : [detailOf([...container, name], columns.toSorted(byPosition).map(columnOf))],
  );
  const reason = `Studio reads ${MAX_DESCRIBED_COLUMNS} columns of a schema at once, and this one has more.`;
  return batchOf(details, isFull ? of(details.length, reason) : cut);
}

/** One object after another, for a schema the view of all columns says nothing of. */
async function describeSingly(
  catalog: Catalog,
  container: Path,
  names: readonly string[],
  cut: ObjectDetailBatch["truncated"],
): Promise<ObjectDetailBatch> {
  const details: ObjectDetail[] = [];
  for (const name of names.slice(0, MAX_DESCRIBED_SINGLY)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- they share one connection, which answers one at a time.
      details.push(detailOf([...container, name], await columnsOf(catalog, [...container, name])));
    } catch (error) {
      // One that cannot be read leaves the others as they are.
      if (!isAnswer(catalog, error)) throw error;
    }
  }
  if (names.length <= MAX_DESCRIBED_SINGLY) return batchOf(details, cut);
  const reason = "Columns were read for the first 100 objects of this schema.";
  return batchOf(details, { limit: MAX_DESCRIBED_SINGLY, reason });
}

function batchOf(details: readonly ObjectDetail[], truncated: ObjectDetailBatch["truncated"]): ObjectDetailBatch {
  return { details, ...(truncated === undefined ? {} : { truncated }) };
}

export async function readTree(catalog: Catalog, request: TreeRequest): Promise<TreeAnswer> {
  switch (request.action) {
    case "containers":
      return { containers: await listContainers(catalog, request.parent) };
    case "count":
      return { counts: await countObjects(catalog, request.container) };
    case "list": {
      const { container, kind } = request;
      const objects = await list(catalog, container, kind);
      return { objects: objects.map(({ name }): DatabaseObject => ({ path: [...container, name], name, kind })) };
    }
    case "describe":
      return { detail: await describeObject(catalog, request.path, request.kind) };
    case "describeMany":
      return describeObjects(catalog, request.container, request.kind, request.limit);
  }
}

const OWN_DATABASE_ONLY =
  "Redshift shows this statement only in the object's own database. Open a connection to that database.";
const NO_FUNCTION_SOURCE =
  "Redshift has no command that shows a function's statement. Read prosrc in pg_proc in the editor.";
/** The types of a procedure's arguments, as they may stand in a statement. */
const ARGUMENT_TYPES = /^[A-Za-z0-9_ ,.()[\]]*$/;

export async function readSource(catalog: Catalog, path: Path, kind: string): Promise<ObjectSourceDocument> {
  parts(path, 3);
  return { path, kind, parts: [await definitionOf(catalog, path, kind)] };
}

/** A name as it stands in a statement. */
function quotedName(name: string): string {
  if (name.includes("\0")) throw new RedshiftError("query", "The name holds a character that cannot be sent.");
  return `"${name.replaceAll('"', '""')}"`;
}

/** The command that shows the object, or why there is none. */
async function commandFor(
  catalog: Catalog,
  path: Path,
  kind: string,
): Promise<{ readonly text: string } | { readonly unavailable: string }> {
  const [database, schema = "", name = ""] = path;
  if (kind === "function") return { unavailable: NO_FUNCTION_SOURCE };
  if (kind === "external_table") return { text: `SHOW EXTERNAL TABLE ${path.map(quotedName).join(".")}` };
  if (database !== catalog.database) return { unavailable: OWN_DATABASE_ONLY };
  if (kind !== "procedure") {
    return { text: `SHOW ${kind === "table" ? "TABLE" : "VIEW"} ${quotedName(schema)}.${quotedName(name)}` };
  }
  // The path is only looked up: what is sent is what the server lists now.
  const listed = await listRoutines(catalog, path.slice(0, 2), kind);
  const found = listed.find((each) => each.name === name);
  if (found === undefined) throw missing(path);
  const { bare = "", types = "" } = found;
  if (!ARGUMENT_TYPES.test(types)) {
    return { unavailable: "The types of this procedure's arguments cannot be written into a statement." };
  }
  return { text: `SHOW PROCEDURE ${quotedName(schema)}.${quotedName(bare)}(${types})` };
}

async function definitionOf(catalog: Catalog, path: Path, kind: string): Promise<ObjectSourcePart> {
  const part = { id: "ddl", label: "DDL" };
  const command = await commandFor(catalog, path, kind);
  if ("unavailable" in command) return { ...part, ...command };
  await keepCase(catalog, path);
  const { rows } = await ask(catalog, {
    text: command.text,
    most: MAX_LISTED,
    tooMany: "The server's statement has more lines than Studio reads.",
  });
  const text = rows.map(([first]) => (typeof first === "string" ? first : "")).join("\n");
  if (text.trim() === "") return { ...part, unavailable: "The server answered no statement." };
  const isWhole = /^\s*CREATE\b/i.test(text);
  const isCut = text.length > SOURCE_CHARACTER_LIMIT;
  const reason = `The server's statement is longer than ${SOURCE_CHARACTER_LIMIT} characters.`;
  return {
    ...part,
    label: !isWhole && kind.endsWith("view") ? "The view's SELECT, without CREATE VIEW" : part.label,
    text: isCut ? text.slice(0, SOURCE_CHARACTER_LIMIT) : text,
    language: "sql",
    form: isWhole && !isCut ? "complete" : "partial",
    origin: "regenerated",
    ...(isCut ? { truncated: { limit: SOURCE_CHARACTER_LIMIT, reason } } : {}),
  };
}
