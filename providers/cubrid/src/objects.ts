/**
 * The tree of a connection: the owners, their objects by kind, and the columns, keys and indexes of a relation.
 *
 * Every name goes into a query as a string that is compared, never as a part of a pattern, and every query says how
 * many rows it answers at the most: a list past its bound is refused whole, since a cut one looks complete. The
 * server shows a user the classes they have a right on, and every serial and trigger there is.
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
import { bounded, literal, numberAt, textAt, textOrNull } from "./catalog-text";
import { CubridError, MalformedError } from "./errors";
import { decimalName } from "./values";
import { foreignKeyRows, queryRows, type Reading, type Row } from "./result";

/** The most owners and the most objects of one kind that are listed. */
export const MAX_OWNERS = 10_000;
export const MAX_LISTED = 50_000;
/** The most objects, and the most of their columns, that are described at once. */
export const MAX_DESCRIBED = 2_000;
export const MAX_DESCRIBED_COLUMNS = 200_000;

/** What a read of the catalog runs with. */
export interface Catalog extends Reading {
  /** The user the connection signed in as, who is the owner of names a statement does not qualify. */
  readonly user: string;
}

/** A kind of object: the view of the catalog that lists it, its columns, and what of the view is of another kind. */
interface Kind {
  readonly from: string;
  readonly name: string;
  readonly owner: string;
  readonly only?: string;
}

const ofClasses = (type: string): Kind => ({
  from: "db_class",
  name: "class_name",
  owner: "owner_name",
  only: `is_system_class = 'NO' AND class_type = '${type}'`,
});
const ofRoutines = (type: string): Kind => ({
  from: "db_stored_procedure",
  name: "sp_name",
  owner: "owner",
  only: `sp_type = '${type}'`,
});

const KINDS: Readonly<Record<string, Kind>> = Object.freeze({
  table: ofClasses("CLASS"),
  view: ofClasses("VCLASS"),
  procedure: ofRoutines("PROCEDURE"),
  function: ofRoutines("FUNCTION"),
  // A serial with a class belongs to a column that counts by itself.
  serial: { from: "db_serial", name: "name", owner: "owner.name", only: "class_name IS NULL" },
  synonym: { from: "db_synonym", name: "synonym_name", owner: "synonym_owner_name" },
  trigger: { from: "db_trig", name: "trigger_name", owner: "owner_name" },
});

function kindOf(kind: string): Kind {
  const known = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
  if (known === undefined) throw new CubridError("query", "CUBRID has no objects of this kind.");
  return known;
}

/** Whether `view` has a column of this name: the catalog of a newer server has more of them. */
export async function hasColumn(catalog: Reading, view: string, column: string): Promise<boolean> {
  const rows = await queryRows(
    catalog,
    `SELECT COUNT(*) FROM db_attribute WHERE class_name = ${literal(view)} AND attr_name = ${literal(column)}`,
  );
  return numberAt(rows[0] ?? [], 0) > 0;
}

/** The rows of a kind that `owner` has, as a query goes on behind its columns. */
type FromKind = (kind: Kind, owner: string) => string;

/** How a query goes on behind its columns, on this server. */
async function fromKinds(catalog: Catalog): Promise<FromKind> {
  const hasPackages = await hasColumn(catalog, "db_stored_procedure", "pkg_name");
  return ({ from, owner: column, only }, owner) => {
    const conditions = [`${column} = ${literal(owner)}`, ...(only === undefined ? [] : [only])];
    // Each partition of a table is a class of its own.
    if (from === "db_class") {
      conditions.push(
        `class_name NOT IN (SELECT partition_class_name FROM db_partition WHERE owner_name = ${literal(owner)})`,
      );
    }
    if (from === "db_stored_procedure" && hasPackages) conditions.push("pkg_name IS NULL");
    return `FROM ${from} WHERE ${conditions.join(" AND ")}`;
  };
}

export function missing(path: readonly string[]): CubridError {
  return new CubridError("query", `${path.join(".")} does not exist, or this user may not see it.`);
}

function ownerOf(path: readonly string[]): string {
  const [owner, ...rest] = path;
  if (owner === undefined || rest.length > 0) throw missing(path);
  return owner;
}

/** The owner and the name of an object. A trigger's path may hold its table between the two. */
export function objectOf(path: readonly string[], kind: string): readonly [owner: string, name: string] {
  const [owner, name, ...rest] = path;
  const last = kind === "trigger" && rest.length === 1 ? rest[0] : name;
  if (owner === undefined || last === undefined || rest.length > (kind === "trigger" ? 1 : 0)) throw missing(path);
  return [owner, last];
}

async function listContainers(catalog: Catalog): Promise<readonly Container[]> {
  const rows = await queryRows(catalog, `SELECT name FROM db_user ORDER BY name LIMIT ${MAX_OWNERS + 1}`);
  return bounded(rows, MAX_OWNERS).map((row) => {
    const name = textAt(row, 0);
    return { path: [name], name, level: 0, ...(name === catalog.user ? { isSessionDefault: true } : {}) };
  });
}

async function countObjects(
  catalog: Catalog,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const owner = ownerOf(container);
  const from = await fromKinds(catalog);
  const counts: Record<string, KindCount> = {};
  for (const [id, kind] of Object.entries(KINDS)) {
    // oxlint-disable-next-line no-await-in-loop -- one query runs after another on the one connection.
    const rows = await queryRows(catalog, `SELECT COUNT(*) ${from(kind, owner)}`);
    counts[id] = { count: numberAt(rows[0] ?? [], 0) };
  }
  return counts;
}

async function listObjects(
  catalog: Catalog,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const owner = ownerOf(container);
  const known = kindOf(kind);
  const from = await fromKinds(catalog);
  const isTrigger = kind === "trigger";
  const columns = isTrigger ? `${known.name}, target_owner_name, target_class_name` : known.name;
  const rows = await queryRows(
    catalog,
    `SELECT ${columns} ${from(known, owner)} ORDER BY ${known.name} LIMIT ${MAX_LISTED + 1}`,
  );
  return bounded(rows, MAX_LISTED).map((row) => {
    const name = textAt(row, 0);
    // A trigger may stand on another owner's table, or on none, which its path then leaves out.
    const table = isTrigger && row[1] === owner && row[2] !== null ? [textAt(row, 2)] : [];
    return { path: [owner, ...table, name], name, kind };
  });
}

/** The types the catalog states a length for that says something. */
const SIZED: ReadonlySet<string> = new Set([
  "CHAR",
  "VARCHAR",
  "NCHAR",
  "VARNCHAR",
  "NCHAR VARYING",
  "BIT",
  "VARBIT",
  "BIT VARYING",
]);
const UNBOUNDED = 1_073_741_823;

/** The type of a column as a statement writes it. The catalog calls every VARCHAR a STRING and states its length. */
function columnType(name: string, precision: number, scale: number): string {
  if (name === "NUMERIC") return decimalName(precision, scale);
  if (name === "STRING") return precision === UNBOUNDED ? name : `VARCHAR(${precision})`;
  return SIZED.has(name) && precision !== UNBOUNDED ? `${name}(${precision})` : name;
}

/** What is read of a relation, by its name. */
interface Parts {
  readonly columns: ColumnSchema[];
  readonly indexes: Map<string, IndexSchema>;
  readonly foreignKeys: ForeignKeySchema[];
  hasForeignKeys: boolean;
}

const nothing = (): Parts => ({ columns: [], indexes: new Map(), foreignKeys: [], hasForeignKeys: false });

function partsOf(relations: Map<string, Parts>, row: Row): Parts {
  const name = textAt(row, 0);
  const known = relations.get(name);
  if (known !== undefined) return known;
  const parts = nothing();
  relations.set(name, parts);
  return parts;
}

/** The relations a query is about: their owner, and the condition that says which. */
interface Relations {
  readonly owner: string;
  readonly which: string;
}

async function readIndexes(
  catalog: Catalog,
  { owner, which }: Relations,
  into: ReadonlyMap<string, Parts>,
): Promise<void> {
  // The two are joined here: the server takes a hundred times longer for it over a few thousand tables.
  const indexes = await queryRows(
    catalog,
    `SELECT class_name, index_name, is_unique, is_primary_key, is_foreign_key FROM db_index WHERE owner_name = ${literal(owner)} AND ${which} ORDER BY class_name, index_name`,
  );
  for (const row of indexes) {
    const parts = into.get(textAt(row, 0));
    // A relation made between the two reads has no columns here yet.
    if (parts === undefined) continue;
    const [name, isPrimary, isForeign] = [textAt(row, 1), row[3] === "YES", row[4] === "YES"];
    if (isForeign) parts.hasForeignKeys = true;
    parts.indexes.set(name, {
      name,
      columns: [],
      unique: row[2] === "YES",
      ...(isPrimary ? { constraint: "primary-key" } : isForeign ? { constraint: "foreign-key" } : {}),
    });
  }
  const keys = await queryRows(
    catalog,
    `SELECT class_name, index_name, key_attr_name, func FROM db_index_key WHERE owner_name = ${literal(owner)} AND ${which} ORDER BY class_name, index_name, key_order`,
  );
  for (const row of keys) {
    into
      .get(textAt(row, 0))
      ?.indexes.get(textAt(row, 1))
      ?.columns.push(textOrNull(row, 3)?.trim() ?? textAt(row, 2));
  }
}

/** `owner.name` as the server writes it, whose owner is in lower case there and in upper case in the catalog. */
function splitName(name: string): readonly [owner: string, name: string] {
  const at = name.indexOf(".");
  return [name.slice(0, at).toUpperCase(), name.slice(at + 1)];
}

async function readForeignKeys(catalog: Catalog, owner: string, table: string, into: Parts): Promise<void> {
  const rows = await foreignKeyRows(catalog, `${owner}.${table}`);
  for (const row of rows) {
    const [toOwner, toTable] = splitName(textAt(row, 0));
    into.foreignKeys.push({
      columnName: textAt(row, 3),
      referencedTable: toOwner === owner ? toTable : `${toOwner}.${toTable}`,
      referencedPath: [toOwner, toTable],
      referencedColumn: textAt(row, 1),
    });
  }
}

/** The relations with their columns, and whether the bound on columns cut some of them off. */
async function readRelations(
  catalog: Catalog,
  relations: Relations,
  isTable: boolean,
): Promise<{ readonly found: ReadonlyMap<string, Parts>; readonly cut: boolean }> {
  const found = new Map<string, Parts>();
  const rows = await queryRows(
    catalog,
    `SELECT class_name, attr_name, attr_type, data_type, prec, scale, default_value, is_nullable FROM db_attribute WHERE owner_name = ${literal(relations.owner)} AND ${relations.which} ORDER BY class_name, attr_type, def_order LIMIT ${MAX_DESCRIBED_COLUMNS + 1}`,
  );
  for (const row of rows) {
    const parts = partsOf(found, row);
    // A class and a shared attribute hold one value for the whole table, and no row has them.
    if (row[2] !== "INSTANCE") continue;
    const defaultValue = textOrNull(row, 6);
    parts.columns.push({
      name: textAt(row, 1),
      type: columnType(textAt(row, 3), numberAt(row, 4), numberAt(row, 5)),
      nullable: row[7] !== "NO",
      isPrimary: false,
      ...(defaultValue === null ? {} : { defaultValue }),
    });
  }
  const cut = rows.length > MAX_DESCRIBED_COLUMNS;
  // The last relation may have columns behind the bound.
  if (cut) found.delete(textAt(rows.at(-1) as Row, 0));
  if (isTable && found.size > 0) {
    await readIndexes(catalog, relations, found);
    for (const [name, parts] of found) {
      // oxlint-disable-next-line no-await-in-loop -- one question goes after another on the one connection.
      if (parts.hasForeignKeys) await readForeignKeys(catalog, relations.owner, name, parts);
    }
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

const isRelation = (kind: string): boolean => kind === "table" || kind === "view";

async function describeObject(catalog: Catalog, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const [owner, name] = objectOf(path, kind);
  kindOf(kind);
  if (!isRelation(kind)) return detailOf(path, nothing());
  const which = `class_name = ${literal(name)}`;
  const { found } = await readRelations(catalog, { owner, which }, kind === "table");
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
  const owner = ownerOf(container);
  const known = kindOf(kind);
  if (!isRelation(kind)) {
    const objects = await listObjects(catalog, container, kind);
    return batchOf(
      objects.slice(0, most).map(({ path }) => detailOf(path, nothing())),
      objects.length,
      false,
    );
  }
  const from = (await fromKinds(catalog))(known, owner);
  const [row] = await queryRows(catalog, `SELECT COUNT(*) ${from}`);
  if (row === undefined) throw new MalformedError();
  const which = `class_name IN (SELECT class_name ${from} ORDER BY class_name LIMIT ${most})`;
  const { found, cut } = await readRelations(catalog, { owner, which }, kind === "table");
  const details = Array.from(found, ([name, parts]) => detailOf([owner, name], parts));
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
