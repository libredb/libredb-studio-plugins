/**
 * The object tree: schemas, and in each its tables, views and foreign tables. The server's information schema answers
 * for all of them, and every name goes to it as an argument.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { ask, figureOf, type JsonObject } from "./answer";
import { TotalPassedError } from "./answer-total";
import type { Send } from "./client";
import { CratedbError } from "./errors";

/** Each kind of the manifest, with the server's word for it and the package's for many. */
const KINDS = Object.freeze({
  table: { type: "BASE TABLE", many: "tables" },
  view: { type: "VIEW", many: "views" },
  foreign_table: { type: "FOREIGN", many: "foreign tables" },
});
export type Kind = keyof typeof KINDS;

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError(`no kind of the manifest: ${kind}`);
  return kind as Kind;
}

const MAX_SCHEMAS = 5_000;
const MAX_OBJECTS = 10_000;
const MAX_COLUMNS = 100_000;
/** The most tables one statement names, and the most described where the caller sets no other bound. */
const MAX_DESCRIBED = 200;

const counted = (count: number): string => count.toLocaleString("en-US");
const tooMany = (kind: Kind): string =>
  `This schema has more than ${counted(MAX_OBJECTS)} ${KINDS[kind].many}, more than the tree lists.`;
const TOO_MANY_SCHEMAS = `This server has more than ${counted(MAX_SCHEMAS)} schemas, more than the tree lists.`;
const TOO_MANY_COLUMNS = `This table has more than ${counted(MAX_COLUMNS)} columns, more than the tree lists.`;
const NO_TABLE = "The server has no table of this name, or this user has no right to it.";

/** A member of a row that is a text of the server's. */
const textOf = (row: JsonObject, name: string): string => String(row[name] ?? "");

/** The schema and the name of an object's path. */
export function placeOf(path: readonly string[]): readonly [schema: string, name: string] {
  const [schema = "", name = ""] = path;
  return [schema, name];
}

/** The schemas, those whose tables alone this user has rights to among them, which `schemata` leaves out. */
export async function schemaNames(send: Send): Promise<readonly string[]> {
  const rows = await ask(
    send,
    `SELECT schema_name AS name FROM information_schema.schemata UNION SELECT table_schema FROM information_schema.tables ORDER BY 1 LIMIT ${MAX_SCHEMAS + 1}`,
  );
  if (rows.length > MAX_SCHEMAS) throw new CratedbError("byte-budget-refusal", TOO_MANY_SCHEMAS);
  return rows.map((row) => textOf(row, "name"));
}

/** `current` is the schema of the connection. */
export async function listSchemas(send: Send, current: string): Promise<readonly Container[]> {
  return (await schemaNames(send)).map((name) => ({
    path: [name],
    name,
    level: 0,
    isSessionDefault: name === current,
  }));
}

export async function countObjects(send: Send, schema: string): Promise<Readonly<Record<Kind, KindCount>>> {
  const rows = await ask(
    send,
    "SELECT table_type AS kind, count(*) AS n FROM information_schema.tables WHERE table_schema = ? GROUP BY 1",
    [schema],
  );
  const countOf = (kind: Kind): KindCount => {
    const count = figureOf(rows.find((row) => row.kind === KINDS[kind].type)?.n) ?? 0;
    return count > MAX_OBJECTS ? { unavailable: tooMany(kind) } : { count };
  };
  return { table: countOf("table"), view: countOf("view"), foreign_table: countOf("foreign_table") };
}

export async function listObjects(send: Send, schema: string, kind: Kind): Promise<readonly DatabaseObject[]> {
  const rows = await ask(
    send,
    `SELECT table_name AS name, closed FROM information_schema.tables WHERE table_schema = ? AND table_type = ? ORDER BY 1 LIMIT ${MAX_OBJECTS + 1}`,
    [schema, KINDS[kind].type],
  );
  if (rows.length > MAX_OBJECTS) throw new CratedbError("byte-budget-refusal", tooMany(kind));
  const objectOf = (row: JsonObject): DatabaseObject => {
    const name = textOf(row, "name");
    return { path: [schema, name], name, kind, ...(row.closed === true ? { status: "closed" } : {}) };
  };
  return rows.map(objectOf);
}

function columnOf(row: JsonObject, key: readonly string[]): ColumnSchema {
  const { nullable, fallback, made } = row;
  const name = textOf(row, "name");
  const isMade = typeof made === "string" && made !== "";
  const expression = isMade ? `GENERATED ALWAYS AS ${made}` : fallback;
  return {
    name,
    type: textOf(row, "type"),
    // A text before version 6.
    nullable: nullable === true || nullable === "YES",
    isPrimary: key.includes(name),
    ...(typeof expression === "string" && expression !== "" ? { defaultExpression: expression } : {}),
  };
}

/** The one index that is shown, which no statement drops. */
function keyOf(rows: readonly JsonObject[]): readonly IndexSchema[] {
  const [first] = rows;
  if (first === undefined) return [];
  const columns = rows.map((row) => textOf(row, "name"));
  return [{ name: textOf(first, "k"), columns, unique: true, constraint: "primary-key" }];
}

const byTable = (rows: readonly JsonObject[]): ReadonlyMap<string, readonly JsonObject[]> =>
  Map.groupBy(rows, (row) => textOf(row, "t"));

/**
 * The objects of `names`, which are in the order of the server. Where they have more columns than one call takes, those
 * before the first that did not come whole.
 */
async function describe(
  send: Send,
  schema: string,
  names: readonly string[],
): Promise<{ readonly details: readonly ObjectDetail[]; readonly isCut: boolean }> {
  const where = "WHERE table_schema = ? AND table_name = ANY(?) ORDER BY table_name, ordinal_position";
  const answers = await Promise.all(
    [
      `SELECT table_name AS t, column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS fallback, generation_expression AS made FROM information_schema.columns ${where} LIMIT ${MAX_COLUMNS + 1}`,
      `SELECT table_name AS t, constraint_name AS k, column_name AS name FROM information_schema.key_column_usage ${where} LIMIT ${MAX_COLUMNS + 1}`,
    ].map((sql) => ask(send, sql, [schema, names])),
  );
  const cuts = answers.flatMap((rows) => {
    const last = rows[MAX_COLUMNS];
    return last === undefined ? [] : [names.indexOf(textOf(last, "t"))];
  });
  const [columns, keys] = answers.map(byTable) as [ReturnType<typeof byTable>, ReturnType<typeof byTable>];
  const details = names.slice(0, Math.min(names.length, ...cuts)).map((name) => {
    const indexes = keyOf(keys.get(name) ?? []);
    const key = indexes[0]?.columns ?? [];
    return {
      path: [schema, name],
      // A view that is broken has none.
      columns: (columns.get(name) ?? []).map((row) => columnOf(row, key)),
      indexes,
      foreignKeys: [],
    };
  });
  return { details, isCut: cuts.length > 0 };
}

export async function describeOne(send: Send, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  const [schema, name] = placeOf(path);
  const { details, isCut } = await describe(send, schema, [name]);
  const [detail] = details;
  if (isCut || detail === undefined) throw new CratedbError("byte-budget-refusal", TOO_MANY_COLUMNS);
  if (detail.columns.length === 0 && kind !== "view") throw new CratedbError("query", NO_TABLE);
  return detail;
}

/** The columns of the first objects of a kind. */
export async function describeAll(
  send: Send,
  schema: string,
  { kind, limit = MAX_DESCRIBED }: { readonly kind: Kind; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const found = (await listObjects(send, schema, kind)).map(({ name }) => name);
  const wanted = found.slice(0, limit);
  const details: ObjectDetail[] = [];
  const read = (reason = ""): ObjectDetailBatch => ({
    details,
    truncated: {
      limit: details.length,
      reason: `Only the first ${counted(details.length)} were read. ${reason}`.trim(),
    },
  });
  for (let at = 0; at < wanted.length; at += MAX_DESCRIBED) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one group after the other, so what was read stays small.
      const group = await describe(send, schema, wanted.slice(at, at + MAX_DESCRIBED));
      details.push(...group.details);
      if (group.isCut) return read(`They have more than ${counted(MAX_COLUMNS)} columns together.`);
    } catch (error) {
      if (!(error instanceof TotalPassedError) || details.length === 0) throw error;
      return read(error.message);
    }
  }
  return found.length > wanted.length ? read() : { details };
}
