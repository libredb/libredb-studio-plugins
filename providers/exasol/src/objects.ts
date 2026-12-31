/**
 * The tree: every schema the user may see, each with its tables, views, functions and scripts.
 *
 * Each statement names the schema SYS, since a schema of the user's could hold a table of the same name, and reads the
 * views of it that every user may read, which show what this user may see.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  ForeignKeySchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { ExasolError, refusedBeforeSend } from "./errors";
import { isName, nameValue } from "./names";
import type { Read, Row } from "./reads";

const MAX_LISTED = 10_000;
const MAX_DESCRIBED = 200;
/** The most columns, and the most columns of keys, that one call reads. */
const MAX_COLUMN_ROWS = 50_000;

const COUNT = (count: number): string => count.toLocaleString("en-US");

export interface ObjectPlace {
  readonly schema: string;
  readonly name: string;
}

type Told = Pick<DatabaseObject, "status" | "rowCount" | "sizeBytes">;

interface Kind {
  readonly plural: string;
  /** The server's word for the kind where it counts its objects. */
  readonly word: string;
  /** What is read of each object of a schema: its name first, then what `told` reads. */
  readonly select: string;
  /** The column that names the schema. */
  readonly schema: string;
  readonly told?: (cells: Row) => Told;
}

const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  [
    "table",
    {
      plural: "tables",
      word: "TABLE",
      select:
        "T.TABLE_NAME, T.TABLE_ROW_COUNT, S.MEM_OBJECT_SIZE FROM SYS.EXA_ALL_TABLES T LEFT JOIN SYS.EXA_ALL_OBJECT_SIZES S ON S.OBJECT_ID = T.TABLE_OBJECT_ID",
      schema: "T.TABLE_SCHEMA",
      told: ([rows, bytes]) => {
        const [rowCount, sizeBytes] = [countOf(rows), countOf(bytes)];
        return { ...(rowCount === undefined ? {} : { rowCount }), ...(sizeBytes === undefined ? {} : { sizeBytes }) };
      },
    },
  ],
  ["view", { plural: "views", word: "VIEW", select: "VIEW_NAME FROM SYS.EXA_ALL_VIEWS", schema: "VIEW_SCHEMA" }],
  [
    "function",
    {
      plural: "functions",
      word: "FUNCTION",
      select: "FUNCTION_NAME FROM SYS.EXA_ALL_FUNCTIONS",
      schema: "FUNCTION_SCHEMA",
    },
  ],
  [
    "script",
    {
      plural: "scripts",
      word: "SCRIPT",
      select: "SCRIPT_NAME, SCRIPT_TYPE, SCRIPT_LANGUAGE FROM SYS.EXA_ALL_SCRIPTS",
      schema: "SCRIPT_SCHEMA",
      told: (cells) => {
        const status = cells.filter((cell) => typeof cell === "string" && cell !== "").join(", ");
        return status === "" ? {} : { status };
      },
    },
  ],
]);
const WITH_COLUMNS: ReadonlySet<string> = new Set(["table", "view"]);

function kindOf(kind: string): Kind {
  const found = KINDS.get(kind);
  if (found === undefined) throw refusedBeforeSend("The tree of Exasol holds no such kind. Nothing was sent.");
  return found;
}

/** The one schema a container is. */
function schemaOf(container: readonly string[]): string {
  const [schema, ...rest] = container;
  if (schema === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of Exasol holds schemas and no level under one. Nothing was sent.");
  }
  return schema;
}

/** The two parts of an object's path. */
export function placeOf(path: readonly string[]): ObjectPlace {
  const [schema, name, ...rest] = path;
  if (schema === undefined || name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Exasol is named by its schema and its own name. Nothing was sent.");
  }
  return { schema, name };
}

/** A whole number, however large, or undefined for anything else. */
export function countOf(value: unknown): number | undefined {
  const count = typeof value === "string" && /^\d{1,36}$/.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

export async function listContainers(read: Read, schema: string | undefined): Promise<TreeContainersAnswer> {
  const rows = await read(
    `SELECT SCHEMA_NAME FROM SYS.EXA_ALL_SCHEMAS ORDER BY SCHEMA_NAME LIMIT ${MAX_LISTED + 1}`,
    MAX_LISTED + 1,
  );
  if (rows.length > MAX_LISTED) {
    throw new ExasolError("query", `This server has more than ${COUNT(MAX_LISTED)} schemas, more than the tree lists.`);
  }
  const names = rows.map(([name]) => name).filter(isName);
  // The connection's schema is a name as the user typed it, which the server reads in capitals where no schema has it.
  const session = names.find((name) => name === schema) ?? names.find((name) => name === schema?.toUpperCase());
  return {
    containers: names.map((name) => ({
      path: [name],
      name,
      level: 0,
      ...(name === session ? { isSessionDefault: true } : {}),
    })),
  };
}

export async function countObjects(
  read: Read,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const rows = await read(
    `SELECT OBJECT_TYPE, COUNT(*) FROM SYS.EXA_ALL_OBJECTS WHERE ROOT_NAME = ${nameValue(schemaOf(container))} GROUP BY OBJECT_TYPE`,
    1_000,
  );
  const counts = new Map(rows.map(([word, count]) => [word, countOf(count)]));
  return Object.fromEntries([...KINDS].map(([id, { word }]) => [id, { count: counts.get(word) ?? 0 }]));
}

export async function listObjects(
  read: Read,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const schema = schemaOf(container);
  const { plural, select, schema: column, told } = kindOf(kind);
  const rows = await read(
    `SELECT ${select} WHERE ${column} = ${nameValue(schema)} ORDER BY 1 LIMIT ${MAX_LISTED + 1}`,
    MAX_LISTED + 1,
  );
  if (rows.length > MAX_LISTED) {
    throw new ExasolError(
      "query",
      `This schema has more than ${COUNT(MAX_LISTED)} ${plural}, more than the tree lists.`,
    );
  }
  return rows.flatMap(([name, ...cells]) =>
    isName(name) ? [{ path: [schema, name], name, kind, ...told?.(cells) }] : [],
  );
}

/** The rows of `sql` by the table their first cell names. */
function byTable(rows: readonly Row[]): ReadonlyMap<unknown, readonly Row[]> {
  const tables = new Map<unknown, Row[]>();
  for (const [table, ...cells] of rows) {
    const known = tables.get(table);
    if (known === undefined) tables.set(table, [cells]);
    else known.push(cells);
  }
  return tables;
}

interface Keys {
  readonly primary: ReadonlySet<unknown>;
  readonly foreign: readonly ForeignKeySchema[];
}

function keysOf(rows: readonly Row[]): Keys {
  return {
    primary: new Set(rows.filter(([type]) => type === "PRIMARY KEY").map(([, column]) => column)),
    foreign: rows.flatMap(([type, columnName, schema, table, referencedColumn]) =>
      type === "FOREIGN KEY" &&
      typeof columnName === "string" &&
      typeof referencedColumn === "string" &&
      isName(schema) &&
      isName(table)
        ? [{ columnName, referencedTable: `${schema}.${table}`, referencedPath: [schema, table], referencedColumn }]
        : [],
    ),
  };
}

function columnsOf(rows: readonly Row[], { primary }: Keys): readonly ColumnSchema[] {
  return rows.flatMap(([name, type, isNullable, expression]) =>
    typeof name === "string" && typeof type === "string"
      ? [
          {
            name,
            type,
            // A column of a view states nothing here, and it may be null.
            nullable: isNullable !== false,
            isPrimary: primary.has(name),
            ...(typeof expression === "string" && expression !== "" ? { defaultExpression: expression } : {}),
          },
        ]
      : [],
  );
}

/** The details of the objects `names` of a schema, one the server states no column of left out. */
async function detailsOf(read: Read, schema: string, names: readonly string[]): Promise<readonly ObjectDetail[]> {
  if (names.length === 0) return [];
  const all = names.map(nameValue).join(", ");
  const rowsOf = async (
    select: string,
    prefix: string,
    more: string,
  ): Promise<ReadonlyMap<unknown, readonly Row[]>> => {
    const rows = await read(
      `SELECT ${select} WHERE ${prefix}_SCHEMA = ${nameValue(schema)} AND ${prefix}_TABLE IN (${all}) ${more} LIMIT ${MAX_COLUMN_ROWS + 1}`,
      MAX_COLUMN_ROWS + 1,
    );
    if (rows.length > MAX_COLUMN_ROWS) {
      throw new ExasolError(
        "query",
        `These tables have more than ${COUNT(MAX_COLUMN_ROWS)} columns, more than one call reads. Open them one by one.`,
      );
    }
    return byTable(rows);
  };
  const columns = await rowsOf(
    "COLUMN_TABLE, COLUMN_NAME, COLUMN_TYPE, COLUMN_IS_NULLABLE, COLUMN_DEFAULT FROM SYS.EXA_ALL_COLUMNS",
    "COLUMN",
    "ORDER BY COLUMN_TABLE, COLUMN_ORDINAL_POSITION",
  );
  const keys = await rowsOf(
    "CONSTRAINT_TABLE, CONSTRAINT_TYPE, COLUMN_NAME, REFERENCED_SCHEMA, REFERENCED_TABLE, REFERENCED_COLUMN FROM SYS.EXA_ALL_CONSTRAINT_COLUMNS",
    "CONSTRAINT",
    "AND CONSTRAINT_TYPE <> 'NOT NULL' ORDER BY CONSTRAINT_TABLE, CONSTRAINT_NAME, ORDINAL_POSITION",
  );
  return names.flatMap((name) => {
    const own = columns.get(name);
    if (own === undefined) return [];
    const stated = keysOf(keys.get(name) ?? []);
    return [{ path: [schema, name], columns: columnsOf(own, stated), indexes: [], foreignKeys: stated.foreign }];
  });
}

function checkHasColumns(kind: string): void {
  kindOf(kind);
  if (!WITH_COLUMNS.has(kind)) throw refusedBeforeSend("Only a table and a view have columns. Nothing was sent.");
}

export async function describeOne(read: Read, path: readonly string[], kind: string): Promise<ObjectDetail> {
  checkHasColumns(kind);
  const { schema, name } = placeOf(path);
  const [detail] = await detailsOf(read, schema, [name]);
  if (detail === undefined) {
    throw new ExasolError("query", "The server states no columns of it: refresh the tree to see whether it is there.");
  }
  return detail;
}

export async function describeAll(
  read: Read,
  {
    container,
    kind,
    limit = MAX_DESCRIBED,
  }: { readonly container: readonly string[]; readonly kind: string; readonly limit?: number },
): Promise<ObjectDetailBatch> {
  checkHasColumns(kind);
  const schema = schemaOf(container);
  const names = (await listObjects(read, container, kind)).map(({ name }) => name);
  const most = Math.min(limit, MAX_DESCRIBED);
  return {
    details: await detailsOf(read, schema, names.slice(0, most)),
    ...(names.length > most ? { truncated: { limit: most, reason: `Only the first ${COUNT(most)} were read.` } } : {}),
  };
}
