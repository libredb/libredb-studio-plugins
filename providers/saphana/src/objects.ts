/**
 * The tree of a connection: its schemas, their objects by kind, the columns, keys and indexes of a relation, and the
 * statement the server writes for an object.
 *
 * Every name goes into a query as a string that is compared, never as a part of a pattern, and every query says how
 * many rows it answers at the most: a list past its bound is refused whole, since a cut one looks complete.
 */
import {
  type ColumnSchema,
  type Container,
  type DatabaseObject,
  type ForeignKeySchema,
  type IndexSchema,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { bounded, literal, numberAt, textAt, textOrNull } from "./catalog-text";
import { HanaError, MalformedError } from "./errors";
import { type Asking, queryRows, type Row } from "./result";
import { CODE } from "./server-failure";

/** The most schemas and the most objects of one kind that are listed. */
export const MAX_SCHEMAS = 10_000;
export const MAX_LISTED = 50_000;
/** The most objects, and the most of their columns, that are described at once. */
export const MAX_DESCRIBED = 2_000;
export const MAX_DESCRIBED_COLUMNS = 200_000;

/** What a read of the catalog runs with. */
export interface Catalog extends Asking {
  /** The schema of names a statement does not qualify. */
  readonly defaultSchema: string;
}

/** A kind of object: the view of the catalog that lists it, and what of the view is no object of a user. */
interface Kind {
  readonly from: string;
  readonly name: string;
  readonly only?: string;
  /** Whether the view says that an object is valid. */
  readonly tellsValid: boolean;
}

/** The objects the server makes for an identity column and for a trigger of its own have names of this form. */
const notOfServer = (name: string, front: string): string =>
  String.raw`${name} NOT LIKE '\_SYS\_${front}\_%' ESCAPE '\'`;

const KINDS: Readonly<Record<string, Kind>> = Object.freeze({
  table: {
    from: "SYS.TABLES",
    name: "TABLE_NAME",
    only: "IS_USER_DEFINED_TYPE = 'FALSE'",
    tellsValid: false,
  },
  view: { from: "SYS.VIEWS", name: "VIEW_NAME", tellsValid: true },
  procedure: { from: "SYS.PROCEDURES", name: "PROCEDURE_NAME", tellsValid: true },
  function: { from: "SYS.FUNCTIONS", name: "FUNCTION_NAME", tellsValid: true },
  sequence: {
    from: "SYS.SEQUENCES",
    name: "SEQUENCE_NAME",
    only: notOfServer("SEQUENCE_NAME", "SEQUENCE"),
    tellsValid: false,
  },
  synonym: { from: "SYS.SYNONYMS", name: "SYNONYM_NAME", tellsValid: true },
  trigger: {
    from: "SYS.TRIGGERS",
    name: "TRIGGER_NAME",
    only: notOfServer("TRIGGER_NAME", "TRIGGER"),
    tellsValid: true,
  },
});

function kindOf(kind: string): Kind {
  const known = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
  if (known === undefined) throw new HanaError("query", "SAP HANA has no objects of this kind.");
  return known;
}

/** The rows of `kind` in `schema`, as a query goes on behind its columns. */
function fromKind({ from, only }: Kind, schema: string): string {
  return `FROM ${from} WHERE SCHEMA_NAME = ${literal(schema)}${only === undefined ? "" : ` AND ${only}`}`;
}

function missing(path: readonly string[]): HanaError {
  return new HanaError("query", `${path.join(".")} does not exist, or this user may not see it.`);
}

function schemaOf(path: readonly string[]): string {
  const [schema, ...rest] = path;
  if (schema === undefined || rest.length > 0) throw missing(path);
  return schema;
}

/** The schema and the name of an object. A trigger's path may hold its table between the two. */
function objectOf(path: readonly string[], kind: string): readonly [schema: string, name: string] {
  const [schema, name, ...rest] = path;
  const last = kind === "trigger" && rest.length === 1 ? rest[0] : name;
  if (schema === undefined || last === undefined || rest.length > (kind === "trigger" ? 1 : 0)) throw missing(path);
  return [schema, last];
}

async function listContainers(catalog: Catalog): Promise<readonly Container[]> {
  const rows = await queryRows(
    catalog,
    `SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE HAS_PRIVILEGES = 'TRUE' ORDER BY SCHEMA_NAME LIMIT ${MAX_SCHEMAS + 1}`,
  );
  return bounded(rows, MAX_SCHEMAS).map((row) => {
    const name = textAt(row, 0);
    return { path: [name], name, level: 0, ...(name === catalog.defaultSchema ? { isSessionDefault: true } : {}) };
  });
}

async function countObjects(
  catalog: Catalog,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const schema = schemaOf(container);
  const counts = Object.entries(KINDS).map(
    ([id, kind]) => `SELECT ${literal(id)} KIND, COUNT(*) N ${fromKind(kind, schema)}`,
  );
  const rows = await queryRows(catalog, counts.join(" UNION ALL "));
  return Object.fromEntries(rows.map((row) => [textAt(row, 0), { count: numberAt(row, 1) }]));
}

async function listObjects(
  catalog: Catalog,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const schema = schemaOf(container);
  const known = kindOf(kind);
  const isTrigger = kind === "trigger";
  const columns = [
    known.name,
    known.tellsValid ? "IS_VALID" : "'TRUE'",
    ...(isTrigger ? ["SUBJECT_TABLE_SCHEMA", "SUBJECT_TABLE_NAME"] : []),
  ];
  const rows = await queryRows(
    catalog,
    `SELECT ${columns.join(", ")} ${fromKind(known, schema)} ORDER BY ${known.name} LIMIT ${MAX_LISTED + 1}`,
  );
  return bounded(rows, MAX_LISTED).map((row) => {
    const name = textAt(row, 0);
    // A trigger may stand in another schema than its table, which its path then leaves out.
    const table = isTrigger && row[2] === schema ? [textAt(row, 3)] : [];
    return { path: [schema, ...table, name], name, kind, ...(row[1] === "FALSE" ? { status: "invalid" } : {}) };
  });
}

/** The types whose name says nothing of their size, though the catalog states a length for each. */
const SIZED: ReadonlySet<string> = new Set([
  "CHAR",
  "VARCHAR",
  "NCHAR",
  "NVARCHAR",
  "BINARY",
  "VARBINARY",
  "SHORTTEXT",
  "ALPHANUM",
]);

function typeOf(name: string, length: unknown, scale: unknown): string {
  if (name === "DECIMAL" && typeof scale === "number") return `DECIMAL(${Number(length)},${scale})`;
  return SIZED.has(name) && typeof length === "number" ? `${name}(${length})` : name;
}

/** What is read of a relation, by its name. */
interface Parts {
  readonly columns: ColumnSchema[];
  readonly indexes: Map<string, IndexSchema>;
  readonly foreignKeys: ForeignKeySchema[];
}

/** The relations a query is about: one of a name, or the first ones of a kind. */
interface Relations {
  readonly schema: string;
  readonly kind: Kind;
  readonly name?: string;
  readonly first?: number;
}

/** The condition that `column` is the name of one of the relations. */
function among({ schema, kind, name, first }: Relations, column: string): string {
  if (name !== undefined) return `${column} = ${literal(name)}`;
  return `${column} IN (SELECT ${kind.name} ${fromKind(kind, schema)} ORDER BY ${kind.name} LIMIT ${first})`;
}

function partsOf(relations: Map<string, Parts>, row: Row): Parts {
  const name = textAt(row, 0);
  const known = relations.get(name);
  if (known !== undefined) return known;
  const parts: Parts = { columns: [], indexes: new Map(), foreignKeys: [] };
  relations.set(name, parts);
  return parts;
}

/** The columns of the relations, by name, in the order of the names; one more than the bound at the most. */
async function readColumns(catalog: Catalog, which: Relations, isView: boolean): Promise<readonly Row[]> {
  const name = which.kind.name;
  const extra = isView ? "NULL" : "DEFAULT_VALUE";
  return queryRows(
    catalog,
    `SELECT ${name}, COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, ${extra} FROM SYS.${isView ? "VIEW" : "TABLE"}_COLUMNS WHERE SCHEMA_NAME = ${literal(which.schema)} AND ${among(which, name)} ORDER BY ${name}, POSITION LIMIT ${MAX_DESCRIBED_COLUMNS + 1}`,
  );
}

async function readIndexes(catalog: Catalog, which: Relations, into: Map<string, Parts>): Promise<void> {
  const rows = await queryRows(
    catalog,
    `SELECT I.TABLE_NAME, I.INDEX_NAME, I.CONSTRAINT, C.COLUMN_NAME FROM SYS.INDEXES I JOIN SYS.INDEX_COLUMNS C ON C.INDEX_OID = I.INDEX_OID WHERE I.SCHEMA_NAME = ${literal(which.schema)} AND ${among(which, "I.TABLE_NAME")} ORDER BY I.TABLE_NAME, I.INDEX_NAME, C.POSITION`,
  );
  for (const row of rows) {
    const parts = into.get(textAt(row, 0));
    // A relation made between the two reads has no columns here yet.
    if (parts === undefined) continue;
    const name = textAt(row, 1);
    const constraint = textOrNull(row, 2);
    let index = parts.indexes.get(name);
    if (index === undefined) {
      const isPrimary = constraint === "PRIMARY KEY";
      index = {
        name,
        columns: [],
        unique: isPrimary || constraint === "UNIQUE",
        ...(isPrimary ? { constraint: "primary-key" } : {}),
      };
      parts.indexes.set(name, index);
    }
    index.columns.push(textAt(row, 3));
  }
}

async function readForeignKeys(catalog: Catalog, which: Relations, into: Map<string, Parts>): Promise<void> {
  const rows = await queryRows(
    catalog,
    `SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_SCHEMA_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM SYS.REFERENTIAL_CONSTRAINTS WHERE SCHEMA_NAME = ${literal(which.schema)} AND ${among(which, "TABLE_NAME")} ORDER BY TABLE_NAME, CONSTRAINT_NAME, POSITION`,
  );
  for (const row of rows) {
    const [schema, table] = [textAt(row, 2), textAt(row, 3)];
    into.get(textAt(row, 0))?.foreignKeys.push({
      columnName: textAt(row, 1),
      referencedTable: schema === which.schema ? table : `${schema}.${table}`,
      referencedPath: [schema, table],
      referencedColumn: textAt(row, 4),
    });
  }
}

/** The relations with their columns, and whether the bound on columns cut some of them off. */
async function readRelations(
  catalog: Catalog,
  which: Relations,
): Promise<{ readonly found: ReadonlyMap<string, Parts>; readonly cut: boolean }> {
  const isView = which.kind === KINDS.view;
  const found = new Map<string, Parts>();
  const rows = await readColumns(catalog, which, isView);
  for (const row of rows) {
    const defaultValue = textOrNull(row, 6);
    partsOf(found, row).columns.push({
      name: textAt(row, 1),
      type: typeOf(textAt(row, 2), row[3], row[4]),
      nullable: row[5] !== "FALSE",
      isPrimary: false,
      ...(defaultValue === null ? {} : { defaultValue }),
    });
  }
  const cut = rows.length > MAX_DESCRIBED_COLUMNS;
  // The last relation may have columns behind the bound.
  if (cut) found.delete(textAt(rows.at(-1) as Row, 0));
  if (!isView && found.size > 0) {
    await readIndexes(catalog, which, found);
    await readForeignKeys(catalog, which, found);
  }
  return { found, cut };
}

function detailOf(path: readonly string[], { columns, indexes, foreignKeys }: Parts): ObjectDetail {
  const listed = [...indexes.values()];
  const primary = new Set(listed.find(({ constraint }) => constraint === "primary-key")?.columns);
  return {
    path,
    columns: columns.map((column) => (primary.has(column.name) ? { ...column, isPrimary: true } : column)),
    indexes: listed,
    foreignKeys,
  };
}

const NOTHING: Parts = Object.freeze({ columns: [], indexes: new Map(), foreignKeys: [] });
const isRelation = (kind: string): boolean => kind === "table" || kind === "view";

async function describeObject(catalog: Catalog, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const [schema, name] = objectOf(path, kind);
  const known = kindOf(kind);
  if (!isRelation(kind)) return detailOf(path, NOTHING);
  const { found } = await readRelations(catalog, { schema, kind: known, name });
  const parts = found.get(name);
  if (parts === undefined) throw missing(path);
  return detailOf(path, parts);
}

async function describeObjects(
  catalog: Catalog,
  container: readonly string[],
  kind: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const most = Math.min(limit, MAX_DESCRIBED);
  const schema = schemaOf(container);
  const known = kindOf(kind);
  if (!isRelation(kind)) {
    const objects = await listObjects(catalog, container, kind);
    return batchOf(
      objects.slice(0, most).map(({ path }) => detailOf(path, NOTHING)),
      objects.length,
      false,
    );
  }
  const [row] = await queryRows(catalog, `SELECT COUNT(*) ${fromKind(known, schema)}`);
  if (row === undefined) throw new MalformedError();
  const { found, cut } = await readRelations(catalog, { schema, kind: known, first: most });
  const details = Array.from(found, ([name, parts]) => detailOf([schema, name], parts));
  return batchOf(details, numberAt(row, 0), cut);
}

function batchOf(details: readonly ObjectDetail[], total: number, cut: boolean): ObjectDetailBatch {
  if (details.length >= total && !cut) return { details };
  const reason = cut
    ? `The first ${details.length} of ${total} are described: they have ${MAX_DESCRIBED_COLUMNS} columns together, the most Studio reads at once.`
    : `Only the first ${details.length} of ${total} are described.`;
  return { details, truncated: { limit: details.length, reason } };
}

export async function readTree(catalog: Catalog, request: TreeRequest): Promise<TreeAnswer> {
  switch (request.action) {
    case "containers":
      return { containers: await listContainers(catalog) };
    case "count":
      return { counts: await countObjects(catalog, request.container) };
    case "list":
      return { objects: await listObjects(catalog, request.container, request.kind) };
    case "describe":
      return { detail: await describeObject(catalog, request.path, request.kind) };
    case "describeMany":
      return describeObjects(catalog, request.container, request.kind, request.limit);
  }
}

/** Where the server's answer to GET_OBJECT_DEFINITION holds the text. */
const DEFINITION_COLUMN = 4;

export async function readSource(
  catalog: Catalog,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const [schema, name] = objectOf(path, kind);
  return { path, kind, parts: [await definitionOf(catalog, schema, name)] };
}

async function definitionOf(catalog: Catalog, schema: string, name: string): Promise<ObjectSourcePart> {
  const part = { id: "ddl", label: "DDL" };
  // The procedure takes each name between two quotes, and a quote within the name as it is.
  const names = [schema, name].map((each) => literal(`"${each}"`));
  let rows: readonly Row[];
  try {
    rows = await queryRows(catalog, `CALL SYS.GET_OBJECT_DEFINITION(${names.join(", ")})`);
  } catch (error) {
    const code = error instanceof HanaError ? error.facts.engineCode : undefined;
    if (code === String(CODE.noPrivilege)) {
      return { ...part, unavailable: "This user may not read the definition." };
    }
    if (code === String(CODE.noObject)) throw new HanaError("query", "The object does not exist.");
    throw error;
  }
  const [row] = rows;
  const text = row === undefined ? null : textOrNull(row, DEFINITION_COLUMN);
  if (text === null || text.trim() === "") return { ...part, unavailable: "The server answered no definition." };
  const cut = text.length > SOURCE_CHARACTER_LIMIT;
  const reason = `The server's statement is longer than ${SOURCE_CHARACTER_LIMIT} characters.`;
  return {
    ...part,
    text: cut ? text.slice(0, SOURCE_CHARACTER_LIMIT) : text,
    language: "sql",
    form: "complete",
    origin: "regenerated",
    ...(cut ? { truncated: { limit: SOURCE_CHARACTER_LIMIT, reason } } : {}),
  };
}
