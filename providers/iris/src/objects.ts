/**
 * The object tree: the schemas of the connection's namespace, and in each its tables, views, procedures, functions and
 * triggers, as INFORMATION_SCHEMA lists them for this account.
 *
 * The questions are asked one behind the other, and one question reads the columns of a whole schema.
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
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { asCount, asText } from "./answer";
import { type Ask, askWithin, guarded, type Row, unguarded } from "./ask";
import { IrisError } from "./errors";
import { nameOf } from "./names";

export type Kind = "table" | "view" | "procedure" | "function" | "trigger";
/** The kinds, in the order of the manifest. */
export const KINDS: readonly Kind[] = ["table", "view", "procedure", "function", "trigger"];

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  const known = KINDS.find((each) => each === kind);
  if (known === undefined) throw new TypeError(`no kind of the manifest: ${kind}`);
  return known;
}

const MAX_SCHEMAS = 10_000;
const MAX_LISTED = 10_000;
/** The most columns, keys or indexes one question reads. */
const MAX_PARTS = 50_000;
const MAX_DESCRIBED = 2_000;

const I = "INFORMATION_SCHEMA";
/** The words the server has for a view. Every other type of its list is a table. */
const VIEWS = "'VIEW', 'SYSTEM VIEW'";
/** What the name of a procedure ends in that the class of a table brings, and that nobody wrote. */
const OF_A_TABLE = "_extent";

const isRelation = (kind: Kind): boolean => kind === "table" || kind === "view";

/** Whether a schema is the server's own. */
const isOfServer = (schema: string): boolean => /^(?:INFORMATION_SCHEMA$|%|IRIS_SHARD$)/i.test(schema);

function missing(): IrisError {
  return new IrisError("query", "The object does not exist, or the account may not see it.");
}

/** The parts of a path, each a name the server can have; `count` is how many there must be. */
export function partsOf(path: readonly string[], count: number): readonly string[] {
  if (path.length !== count) throw missing();
  return path.map(nameOf);
}

async function containers(ask: Ask, namespace: string): Promise<readonly Container[]> {
  const ofTables = await askWithin(ask, `SELECT DISTINCT %EXACT(TABLE_SCHEMA) AS s FROM ${I}.TABLES`, [], MAX_SCHEMAS);
  const ofRoutines = await askWithin(
    ask,
    `SELECT DISTINCT %EXACT(ROUTINE_SCHEMA) AS s FROM ${I}.ROUTINES`,
    [],
    MAX_SCHEMAS,
  );
  // One schema may be written in more than one way, and the server takes each for the same.
  const names = new Map<string, string>();
  for (const [cell] of [...ofTables, ...ofRoutines]) {
    const name = asText(cell);
    if (name !== "" && !names.has(name.toUpperCase())) names.set(name.toUpperCase(), name);
  }
  // Nothing but the server's own is in the namespace of the system.
  const shown = [...names.values()].filter((name) =>
    namespace === "%SYS" ? name.toUpperCase() !== I : !isOfServer(name),
  );
  return shown
    .toSorted((a, b) => (a < b ? -1 : 1))
    .map((name) => {
      const isSessionDefault = name.toUpperCase() === "SQLUSER";
      return isSessionDefault ? { path: [name], name, level: 0, isSessionDefault } : { path: [name], name, level: 0 };
    });
}

/** A name as the class of a table has it: without the characters a class name cannot have. */
const inClass = (name: string): string => name.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/**
 * The routines of a schema, each with its kind and without those of its tables. The names are compared here.
 */
async function routines(
  ask: Ask,
  schema: string,
): Promise<readonly { readonly name: string; readonly kind: string }[]> {
  const rows = await askWithin(
    ask,
    `SELECT ROUTINE_NAME, ROUTINE_TYPE FROM ${I}.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME`,
    [schema],
    MAX_PARTS,
  );
  const all = rows.map(([name, type]) => ({ name: asText(name), kind: asText(type).toLowerCase() }));
  const isSuspect = (name: string): boolean => name.toLowerCase().endsWith(OF_A_TABLE);
  if (!all.some(({ name }) => isSuspect(name))) return all;
  const tables = await askWithin(ask, `SELECT TABLE_NAME FROM ${I}.TABLES WHERE TABLE_SCHEMA = ?`, [schema], MAX_PARTS);
  const classes = new Set(tables.map(([name]) => inClass(asText(name))));
  return all.filter(({ name }) => !isSuspect(name) || !classes.has(inClass(name.slice(0, -OF_A_TABLE.length))));
}

async function count(ask: Ask, schema: string): Promise<Readonly<Record<string, KindCount>>> {
  const tables = await ask(
    `SELECT TABLE_TYPE, COUNT(*) AS n FROM ${I}.TABLES WHERE TABLE_SCHEMA = ? GROUP BY TABLE_TYPE`,
    [schema],
    100,
  );
  const written = await routines(ask, schema);
  const [triggers] = await ask(`SELECT COUNT(*) AS n FROM ${I}.TRIGGERS WHERE TABLE_SCHEMA = ?`, [schema], 1);
  const sumOf = (rows: readonly Row[], isOne: (type: string) => boolean): KindCount => ({
    count: rows.reduce((sum, [type, n]) => sum + (isOne(asText(type).toUpperCase()) ? (asCount(n) ?? 0) : 0), 0),
  });
  const isView = (type: string): boolean => type === "VIEW" || type === "SYSTEM VIEW";
  return {
    table: sumOf(tables, (type) => !isView(type)),
    view: sumOf(tables, isView),
    procedure: { count: written.filter(({ kind }) => kind === "procedure").length },
    function: { count: written.filter(({ kind }) => kind === "function").length },
    trigger: { count: asCount(triggers?.[0]) ?? 0 },
  };
}

/** The question for the relations or the triggers, whose first column is the name and whose second a trigger's table. */
const LISTING: Readonly<Record<"table" | "view" | "trigger", string>> = {
  table: `SELECT TABLE_NAME FROM ${I}.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE NOT IN (${VIEWS}) ORDER BY TABLE_NAME`,
  view: `SELECT TABLE_NAME FROM ${I}.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN (${VIEWS}) ORDER BY TABLE_NAME`,
  trigger: `SELECT TRIGGER_NAME, TABLE_NAME FROM ${I}.TRIGGERS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, TRIGGER_NAME`,
};

async function list(ask: Ask, schema: string, kind: Kind): Promise<readonly DatabaseObject[]> {
  if (kind === "procedure" || kind === "function") {
    const written = await routines(ask, schema);
    return written.filter((each) => each.kind === kind).map(({ name }) => ({ path: [schema, name], name, kind }));
  }
  const rows = await askWithin(ask, LISTING[kind], [schema], MAX_LISTED);
  return rows.map(([first, second]) => {
    const name = asText(first);
    return { path: kind === "trigger" ? [schema, asText(second), name] : [schema, name], name, kind };
  });
}

/** What is read of a relation. */
interface Parts {
  readonly name: string;
  readonly columns: ColumnSchema[];
  readonly indexes: Map<string, IndexSchema>;
  readonly foreignKeys: ForeignKeySchema[];
}

/** The types whose name says nothing of their size. */
const SIZED = /^(?:var)?(?:char|binary)$/i;
const SCALED = /^(?:numeric|decimal)$/i;

function typeOf(name: string, length: string, precision: string, scale: string): string {
  if (SIZED.test(name) && /^[1-9]\d*$/.test(length)) return `${name}(${length})`;
  if (SCALED.test(name) && /^[1-9]\d*$/.test(precision)) return `${name}(${precision},${scale === "" ? "0" : scale})`;
  return name;
}

/** The columns, indexes and foreign keys of one relation of `schema`, or of all, by the relation's name. */
async function relations(ask: Ask, schema: string, name: string | undefined): Promise<ReadonlyMap<string, Parts>> {
  const where = `TABLE_SCHEMA = ?${name === undefined ? "" : " AND TABLE_NAME = ?"}`;
  const parameters = name === undefined ? [schema] : [schema, name];
  const read = (sql: string): Promise<readonly Row[]> => askWithin(ask, sql, parameters, MAX_PARTS);
  const found = new Map<string, Parts>();
  const columns = await read(
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH || '' AS l, NUMERIC_PRECISION || '' AS p, NUMERIC_SCALE || '' AS s, IS_NULLABLE, PRIMARY_KEY, ${guarded("COLUMN_DEFAULT")} AS d FROM ${I}.COLUMNS WHERE ${where} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
  );
  for (const row of columns) {
    const [table = "", column = "", type = "", length = "", precision = "", scale = "", nullable, primary] =
      row.map(asText);
    let parts = found.get(table.toUpperCase());
    if (parts === undefined) {
      parts = { name: table, columns: [], indexes: new Map(), foreignKeys: [] };
      found.set(table.toUpperCase(), parts);
    }
    const defaultValue = unguarded(asText(row[8]));
    parts.columns.push({
      name: column,
      type: typeOf(type, length, precision, scale),
      nullable: nullable !== "NO",
      isPrimary: primary === "YES",
      ...(defaultValue === "" ? {} : { defaultValue }),
    });
  }
  if (found.size === 0) return found;
  const indexes = await read(
    `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE, PRIMARY_KEY FROM ${I}.INDEXES WHERE ${where} ORDER BY TABLE_NAME, INDEX_NAME, ORDINAL_POSITION`,
  );
  for (const row of indexes) {
    const [table = "", name = "", column = "", nonUnique, primary] = row.map(asText);
    const parts = found.get(table.toUpperCase());
    if (parts === undefined) continue;
    const index = parts.indexes.get(name) ?? {
      name,
      columns: [],
      unique: nonUnique === "0",
      ...(primary === "1" ? { constraint: "primary-key" as const } : {}),
    };
    parts.indexes.set(name, index);
    if (column !== "") index.columns.push(column);
  }
  const keys = await read(
    `SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM ${I}.KEY_COLUMN_USAGE WHERE CONSTRAINT_TYPE = 'FOREIGN KEY' AND ${where} ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
  );
  for (const row of keys) {
    const [table = "", columnName = "", toSchema = "", toTable = "", referencedColumn = ""] = row.map(asText);
    found.get(table.toUpperCase())?.foreignKeys.push({
      columnName,
      referencedTable: toSchema.toUpperCase() === schema.toUpperCase() ? toTable : `${toSchema}.${toTable}`,
      referencedPath: [toSchema, toTable],
      referencedColumn,
    });
  }
  return found;
}

const detailOf = (path: readonly string[], parts?: Parts): ObjectDetail => ({
  path,
  columns: parts?.columns ?? [],
  indexes: [...(parts?.indexes.values() ?? [])],
  foreignKeys: parts?.foreignKeys ?? [],
});

async function describe(ask: Ask, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  const [schema = "", name = ""] = partsOf(path, kind === "trigger" ? 3 : 2);
  if (!isRelation(kind)) return detailOf(path);
  const parts = (await relations(ask, schema, name)).get(name.toUpperCase());
  if (parts === undefined) throw missing();
  return detailOf(path, parts);
}

async function describeMany(ask: Ask, schema: string, kind: Kind, limit = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const listed = await list(ask, schema, kind);
  const wanted = listed.slice(0, Math.min(limit, MAX_DESCRIBED));
  const parts = isRelation(kind) && wanted.length > 0 ? await relations(ask, schema, undefined) : new Map();
  const details = wanted.map(({ path, name }) => detailOf(path, parts.get(name.toUpperCase())));
  if (wanted.length === listed.length) return { details };
  const reason = `Only the first ${wanted.length.toLocaleString("en-US")} of ${listed.length.toLocaleString("en-US")} were read.`;
  return { details, truncated: { limit: wanted.length, reason } };
}

export async function readTree(ask: Ask, namespace: string, request: TreeRequest): Promise<TreeAnswer> {
  if (request.action === "containers") return { containers: await containers(ask, namespace) };
  if (request.action === "describe") return { detail: await describe(ask, request.path, kindOf(request.kind)) };
  const [schema = ""] = partsOf(request.container, 1);
  switch (request.action) {
    case "count":
      return { counts: await count(ask, schema) };
    case "list":
      return { objects: await list(ask, schema, kindOf(request.kind)) };
    case "describeMany":
      return describeMany(ask, schema, kindOf(request.kind), request.limit);
  }
}
