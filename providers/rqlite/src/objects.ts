/**
 * The object tree: a node holds one database, so its tables, views, indexes and triggers stand at the root. Everything
 * is read from SQLite's own catalog, a name as a literal of the statement, since the package sends no parameters.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  ForeignKeySchema,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { unquoteStandard } from "@libredb/provider-sdk/sql";
import { ask, figureIn, type JsonObject, type Outcome, rowsOf, textOf } from "./answer";
import type { Send } from "./client";
import { notRqlite, RqliteError } from "./errors";
import { asLiteral, type Statement, statementOf } from "./texts";

/** Names SQLite makes for itself, which no list shows. */
const OWN = String.raw`name NOT LIKE 'sqlite\_%' ESCAPE '\'`;
const relationsOf = (types: string): string =>
  `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN (${types}) AND ${OWN} ORDER BY name`;
const partsOf = (type: string): string =>
  `SELECT name, tbl_name AS parent FROM sqlite_schema WHERE type = '${type}' AND ${OWN} ORDER BY name`;

/** Each kind of the manifest, with the statement that lists it. The tables of a virtual table's own are not listed. */
export const KINDS = Object.freeze({
  table: relationsOf("'table', 'virtual'"),
  view: relationsOf("'view'"),
  index: partsOf("index"),
  trigger: partsOf("trigger"),
} as const);
export type Kind = keyof typeof KINDS;

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError(`no kind of the manifest: ${kind}`);
  return kind as Kind;
}

const COUNTS = `SELECT CASE type WHEN 'view' THEN 'view' ELSE 'table' END AS kind, count(*) AS n FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual', 'view') AND ${OWN} GROUP BY 1 UNION ALL SELECT type, count(*) FROM sqlite_schema WHERE type IN ('index', 'trigger') AND ${OWN} GROUP BY type`;

/** How many relations one describe of many reads, how many of them in a request, and what all of it may take. */
const MAX_DESCRIBED = 5_000;
const DESCRIBED_AT_ONCE = 200;
const MAX_DESCRIBED_LENGTH = 16 * 1_048_576;
const MAX_DESCRIBED_MS = 30_000;

export async function countObjects(send: Send): Promise<Readonly<Record<Kind, KindCount>>> {
  const rows = await ask(send, COUNTS, "kind", "n");
  // A kind of which there is none has no row.
  const of = (kind: Kind): KindCount => {
    const row = rows.find((each) => each.kind === kind);
    return { count: row === undefined ? 0 : figureIn(row.n) };
  };
  return { table: of("table"), view: of("view"), index: of("index"), trigger: of("trigger") };
}

/** A name of the catalog, which every row has. */
function nameIn(value: unknown): string {
  const name = textOf(value);
  if (name === undefined) throw notRqlite();
  return name;
}

export async function listObjects(send: Send, kind: Kind): Promise<readonly DatabaseObject[]> {
  return (
    await ask(send, KINDS[kind], ...(kind === "index" || kind === "trigger" ? ["name", "parent"] : ["name"]))
  ).map((row) => {
    const name = nameIn(row.name);
    return { path: kind === "trigger" ? [nameIn(row.parent), name] : [name], name, kind };
  });
}

/** The columns of the three statements below. */
const COLUMNS = ["name", "type", "notnull", "dflt_value", "pk"];
const INDEXES = ["name", "unique", "origin", "column_name"];
const FOREIGN_KEYS = ["parent", "column_name", "parent_column", "parent_key"];

/** The three statements that describe the relation `name`: its columns, its indexes and its foreign keys. */
function describing(name: string): readonly Statement[] {
  const of = `${asLiteral(name)}, 'main'`;
  return [
    `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_xinfo(${of}) WHERE hidden <> 1 ORDER BY cid`,
    `SELECT i.name AS name, i."unique" AS "unique", i.origin AS origin, c.name AS column_name FROM pragma_index_list(${of}) AS i LEFT JOIN pragma_index_info(i.name, 'main') AS c ORDER BY i.name, c.seqno`,
    `SELECT f."table" AS parent, f."from" AS column_name, f."to" AS parent_column, (SELECT p.name FROM pragma_table_info(f."table", 'main') AS p WHERE p.pk = f.seq + 1) AS parent_key FROM pragma_foreign_key_list(${of}) AS f ORDER BY f.id, f.seq`,
  ].map(statementOf);
}

function columnOf({ name, type, notnull, dflt_value: written, pk }: JsonObject): ColumnSchema {
  return {
    name: nameIn(name),
    type: textOf(type) ?? "",
    nullable: notnull !== 1,
    isPrimary: figureIn(pk) > 0,
    // The catalog holds the default as it was written, so a text stands there in its quotes.
    ...(typeof written === "string"
      ? { defaultValue: unquoteStandard(written) ?? written, defaultExpression: written }
      : {}),
  };
}

/** The constraint an index was made for, which it cannot be dropped without. */
const CONSTRAINTS: Readonly<Record<string, Pick<IndexSchema, "constraint">>> = Object.freeze({
  u: { constraint: "unique" },
  pk: { constraint: "primary-key" },
});

/** One index, from one row for each of its columns. A part that is an expression has no name and is left out. */
function indexOf([name, parts]: readonly [string, readonly JsonObject[]]): IndexSchema {
  return {
    name,
    columns: parts.flatMap(({ column_name: column }) => (typeof column === "string" ? [column] : [])),
    unique: parts[0]?.unique === 1,
    ...CONSTRAINTS[textOf(parts[0]?.origin) ?? ""],
  };
}

const indexesOf = (rows: readonly JsonObject[]): readonly IndexSchema[] =>
  [...Map.groupBy(rows, (row) => nameIn(row.name))].map(indexOf);

const foreignKeyOf = (row: JsonObject): ForeignKeySchema => ({
  columnName: nameIn(row.column_name),
  referencedTable: nameIn(row.parent),
  // A key that names no column of its parent is about the parent's primary key.
  referencedColumn: textOf(row.parent_column) ?? textOf(row.parent_key) ?? "",
});

function detailOf(path: readonly string[], [columns, indexes, foreignKeys]: readonly Outcome[]): ObjectDetail {
  const found = rowsOf(columns, COLUMNS);
  if (found.length === 0) throw new RqliteError("query", "This database has no table or view of this name.");
  return {
    path,
    columns: found.map(columnOf),
    indexes: indexesOf(rowsOf(indexes, INDEXES)),
    foreignKeys: rowsOf(foreignKeys, FOREIGN_KEYS).map(foreignKeyOf),
  };
}

export async function describeOne(send: Send, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  if (kind === "index" || kind === "trigger") return { path, columns: [], indexes: [], foreignKeys: [] };
  const statements = describing(path.at(-1) ?? "");
  return detailOf(path, (await send({ route: "read", statements })).outcomes);
}

/**
 * The columns, indexes and foreign keys of the relations of a kind. The three statements of each stand for themselves
 * in a request, so a view whose table is gone, or a table that is gone itself by then, takes only its own answer with
 * it, and is left out. Where the call has taken all it may, what was read by then is the answer.
 */
export async function describeAll(
  send: Send,
  { kind, limit = MAX_DESCRIBED }: { readonly kind: Kind; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const names = (await listObjects(send, kind)).map(({ name }) => name);
  const most = Math.min(limit, MAX_DESCRIBED);
  const wanted = names.slice(0, most);
  const ends = performance.now() + MAX_DESCRIBED_MS;
  const details: ObjectDetail[] = [];
  let [at, length] = [0, 0];
  while (at < wanted.length && length < MAX_DESCRIBED_LENGTH && performance.now() < ends) {
    const part = wanted.slice(at, at + DESCRIBED_AT_ONCE);
    // oxlint-disable-next-line no-await-in-loop -- one request after the other, so what they hold together is bounded.
    const answer = await send({ route: "read", statements: part.flatMap(describing) });
    for (const [index, name] of part.entries()) {
      const outcomes = answer.outcomes.slice(index * 3, index * 3 + 3);
      if (outcomes.some((outcome) => "refusal" in outcome)) continue;
      // Without a column it is gone since the names were read.
      if (rowsOf(outcomes[0], COLUMNS).length > 0) details.push(detailOf([name], outcomes));
    }
    at += part.length;
    length += answer.length;
  }
  if (at === names.length) return { details };
  return {
    details,
    truncated: {
      limit: at,
      reason: `Only the first ${at.toLocaleString("en-US")} of ${names.length.toLocaleString("en-US")} were read.`,
    },
  };
}
