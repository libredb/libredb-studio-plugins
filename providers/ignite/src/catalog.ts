/**
 * The tree: every schema with its tables and views. PUBLIC and SYS are always there, and a cache with types of SQL has
 * a schema of its own name. A cache without a table has no SQL, so it has no place here.
 *
 * No statement of the package names an engine, since a node that is not configured with a list of them refuses that. So
 * each is written as both take it, and what they answer differently is read in both forms.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { AnswerError, IgniteError, refusedBeforeSend } from "./errors";
import { isIgnite } from "./functions";
import { classWord, isName, nameValue, quotedName, sqlWord } from "./names";
import type { Read, Row } from "./reads";
import { type Cell, JavaClass } from "./values";

const MAX_LISTED = 10_000;
const MAX_DESCRIBED = 200;
const MAX_COLUMNS_OF_TABLE = 5_000;
const MAX_INDEXES = 1_000;
const DEFAULT_SCHEMA = "PUBLIC";
const UNKNOWN_TYPE = "unknown";
const SIZED: ReadonlySet<string> = new Set(["VARCHAR", "VARBINARY"]);
/** The key and the value of an entry as one object each, which a table has beside its columns. */
const WHOLE_ENTRY: ReadonlySet<string> = new Set(["_KEY", "_VAL"]);

const COUNT = (count: number): string => count.toLocaleString("en-US");

export interface ObjectPlace {
  readonly schema: string;
  readonly name: string;
}

interface Kind {
  readonly plural: string;
  /** The statement that lists the names of a schema's objects, at most `limit` of them. */
  readonly list: (schema: string, limit: number) => string;
  /** Where the types of an object's columns are. */
  readonly columns: (place: ObjectPlace) => string;
}

const COLUMN_MEMBERS = 'COLUMN_NAME, TYPE, "PRECISION", "SCALE", NULLABLE';

const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  [
    "table",
    {
      plural: "tables",
      list: (schema, limit) =>
        `SELECT TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME = ${schema} ORDER BY TABLE_NAME LIMIT ${limit}`,
      columns: ({ schema, name }) =>
        `SELECT ${COLUMN_MEMBERS}, PK, DEFAULT_VALUE FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = ${nameValue(schema)} AND TABLE_NAME = ${nameValue(name)}`,
    },
  ],
  [
    "view",
    {
      plural: "views",
      list: (schema, limit) => `SELECT NAME FROM SYS.VIEWS WHERE "SCHEMA" = ${schema} ORDER BY NAME LIMIT ${limit}`,
      columns: ({ schema, name }) =>
        `SELECT ${COLUMN_MEMBERS} FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = ${nameValue(schema)} AND VIEW_NAME = ${nameValue(name)}`,
    },
  ],
]);

function kindOf(kind: string): Kind {
  const found = KINDS.get(kind);
  if (found === undefined) throw refusedBeforeSend("The tree of Ignite holds no such kind. Nothing was sent.");
  return found;
}

/** The one schema a container is. */
function schemaOf(container: readonly string[]): string {
  const [schema, ...rest] = container;
  if (schema === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of Ignite holds schemas and no level under one. Nothing was sent.");
  }
  return schema;
}

/** The two parts of an object's path. */
export function placeOf(path: readonly string[]): ObjectPlace {
  const [schema, name, ...rest] = path;
  if (schema === undefined || name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Ignite is named by its schema and its own name. Nothing was sent.");
  }
  return { schema, name };
}

export async function listContainers(read: Read, schema = DEFAULT_SCHEMA): Promise<TreeContainersAnswer> {
  const { rows } = await read(
    `SELECT SCHEMA_NAME FROM SYS.SCHEMAS ORDER BY SCHEMA_NAME LIMIT ${MAX_LISTED + 1}`,
    MAX_LISTED + 1,
  );
  if (rows.length > MAX_LISTED) throw tooMany("server", "schemas");
  const names = rows.map(([name]) => name).filter(isName);
  return {
    containers: names.map((name) => ({
      path: [name],
      name,
      level: 0,
      ...(name === schema ? { isSessionDefault: true } : {}),
    })),
  };
}

function tooMany(where: string, plural: string): IgniteError {
  return new IgniteError(
    "query",
    `This ${where} has more than ${COUNT(MAX_LISTED)} ${plural}, more than the tree lists.`,
  );
}

async function namesOfKind(read: Read, schema: string, id: string): Promise<readonly string[]> {
  const { list, plural } = kindOf(id);
  const { rows } = await read(list(nameValue(schema), MAX_LISTED + 1), MAX_LISTED + 1);
  if (rows.length > MAX_LISTED) throw tooMany("schema", plural);
  return rows.map(([name]) => name).filter(isName);
}

export async function countObjects(
  read: Read,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const schema = schemaOf(container);
  const counts: Record<string, KindCount> = {};
  for (const id of KINDS.keys()) {
    try {
      counts[id] = { count: (await namesOfKind(read, schema, id)).length };
    } catch (error) {
      if (!isAnswer(error)) throw error;
      counts[id] = { unavailable: error.message };
    }
  }
  return counts;
}

/** Whether a failure is the word on one statement, after which the connection goes on. */
export function isAnswer(error: unknown): error is IgniteError {
  return error instanceof AnswerError || (error instanceof IgniteError && error.kind === "query");
}

export async function listObjects(
  read: Read,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const schema = schemaOf(container);
  return (await namesOfKind(read, schema, kind)).map((name) => ({ path: [schema, name], name, kind }));
}

/** The type of a column in the words of SQL. One engine answers its Java class by name, the other by number. */
function typeOf(type: Cell | undefined, precision: Cell | undefined, scale: Cell | undefined): string {
  const word = sqlWord(type instanceof JavaClass ? classWord(type.hash) : String(type));
  const size = (value: Cell | undefined): value is number => typeof value === "number" && value >= 0;
  if (word === "DECIMAL" && size(precision))
    return size(scale) ? `${word}(${precision},${scale})` : `${word}(${precision})`;
  return SIZED.has(word) && size(precision) ? `${word}(${precision})` : word;
}

/** The names of an object's columns as they were declared, which the list of columns does not keep to. */
async function declaredNames(read: Read, { schema, name }: ObjectPlace): Promise<readonly string[] | IgniteError> {
  try {
    return (await read(`SELECT * FROM ${quotedName(schema)}.${quotedName(name)} WHERE 1 = 0`, 1)).columns;
  } catch (error) {
    if (!isAnswer(error)) throw error;
    return error;
  }
}

/** The default of a column. GridGain states none as the text null. */
function defaultOf(stated: Cell | undefined, version: string | undefined): string | undefined {
  if (typeof stated !== "string") return undefined;
  return stated === "null" && version !== undefined && !isIgnite(version) ? undefined : stated;
}

export async function columnsOf(
  read: Read,
  place: ObjectPlace,
  kind: string,
  version?: string,
): Promise<readonly ColumnSchema[]> {
  const { rows } = await read(kindOf(kind).columns(place), MAX_COLUMNS_OF_TABLE);
  const listed = new Map<string, Row>();
  for (const row of rows) if (typeof row[0] === "string") listed.set(row[0], row);
  // A cache of plain keys and values has no column beside the two.
  if (listed.size > WHOLE_ENTRY.size) for (const name of WHOLE_ENTRY) listed.delete(name);
  const declared = await declaredNames(read, place);
  if (declared instanceof IgniteError && listed.size === 0) throw declared;
  const names = declared instanceof IgniteError ? [...listed.keys()].sort() : declared;
  return names.map((name) => {
    const [, type, precision, scale, nullable, isKey, initial] = listed.get(name) ?? [];
    const isPrimary = isKey === true;
    const defaultValue = defaultOf(initial, version);
    return {
      name,
      type: type === undefined ? UNKNOWN_TYPE : typeOf(type, precision, scale),
      // The server tells a column of the key as one that may hold no value, and takes none without it.
      nullable: nullable !== false && !isPrimary,
      isPrimary,
      ...(defaultValue === undefined ? {} : { defaultValue }),
    };
  });
}

export async function indexesOf(read: Read, { schema, name }: ObjectPlace): Promise<readonly IndexSchema[]> {
  const { rows } = await read(
    `SELECT INDEX_NAME, COLUMNS, IS_UNIQUE FROM SYS.INDEXES WHERE SCHEMA_NAME = ${nameValue(schema)} AND TABLE_NAME = ${nameValue(name)} ORDER BY INDEX_NAME`,
    MAX_INDEXES,
  );
  return rows.flatMap(([index, columns, unique]): IndexSchema[] => {
    if (typeof index !== "string" || typeof columns !== "string" || index.endsWith("_proxy")) return [];
    const names = Array.from(columns.matchAll(/"((?:[^"]|"")*)"/g), ([, column]) => column!.replaceAll('""', '"'));
    return names.length === 0 ? [] : [{ name: index, columns: names, unique: unique === true }];
  });
}

export async function describeOne(
  read: Read,
  path: readonly string[],
  kind: string,
  version?: string,
): Promise<ObjectDetail> {
  const place = placeOf(path);
  const columns = await columnsOf(read, place, kind, version);
  let indexes: ObjectDetail["indexes"] = [];
  try {
    if (kind === "table") indexes = await indexesOf(read, place);
  } catch (error) {
    if (!isAnswer(error)) throw error;
    indexes = { unavailable: error.message };
  }
  return { path, columns, indexes, foreignKeys: [] };
}

/** One that cannot be read is left out, since it may have been dropped meanwhile. */
export async function describeAll(
  read: Read,
  {
    container,
    kind,
    limit = MAX_DESCRIBED,
  }: { readonly container: readonly string[]; readonly kind: string; readonly limit?: number },
  version?: string,
): Promise<ObjectDetailBatch> {
  const schema = schemaOf(container);
  const names = await namesOfKind(read, schema, kind);
  const details: ObjectDetail[] = [];
  let failure: IgniteError | undefined;
  for (const name of names.slice(0, limit)) {
    try {
      details.push(await describeOne(read, [schema, name], kind, version));
    } catch (error) {
      if (!isAnswer(error)) throw error;
      failure ??= error;
    }
  }
  if (failure !== undefined && details.length === 0) throw failure;
  return {
    details,
    ...(names.length > limit ? { truncated: { limit, reason: `Only the first ${COUNT(limit)} were read.` } } : {}),
  };
}
