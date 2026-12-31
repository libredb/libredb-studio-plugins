/**
 * The object tree: databases, and in each its tables, views and flows. The server's information schema answers for all
 * of them, so a level of the tree is one statement or two.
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
import { ask, figureOf, type JsonObject, tableOf } from "./answer";
import { TotalPassedError } from "./answer-total";
import type { Send } from "./client";
import { GreptimedbError, isRefusal } from "./errors";
import { asIdentifier, asText, isName } from "./names";

export const KINDS = Object.freeze(["table", "view", "flow"] as const);
export type Kind = (typeof KINDS)[number];

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  const found = KINDS.find((each) => each === kind);
  if (found === undefined) throw new TypeError(`no kind of the manifest: ${kind}`);
  return found;
}

const MAX_DATABASES = 5_000;
const MAX_OBJECTS = 10_000;
const MAX_COLUMNS = 100_000;
/** The most tables one statement names, and the most described where the caller sets no other bound. */
const MAX_DESCRIBED = 200;
const VIEWS_AT_ONCE = 4;
/** Where a flow is shown whose own database is not known. */
const DEFAULT_DATABASE = "public";

const counted = (count: number): string => count.toLocaleString("en-US");
const tooMany = (kind: Kind): string =>
  `This database has more than ${counted(MAX_OBJECTS)} ${kind}s, more than the tree lists.`;
const TOO_MANY_DATABASES = `This server has more than ${counted(MAX_DATABASES)} databases, more than the tree lists.`;
const TOO_MANY_COLUMNS = `This table has more than ${counted(MAX_COLUMNS)} columns, more than the tree lists.`;
const NO_TABLE = "The server has no table of this name.";

/** A member of a row that is a text of the server's. */
const textOf = (row: JsonObject, name: string): string => String(row[name] ?? "");

/** The database and the name of an object's path. */
export function placeOf(path: readonly string[]): readonly [database: string, name: string] {
  const [database = "", name = ""] = path;
  return [database, name];
}

async function databaseNames(send: Send): Promise<readonly string[]> {
  const rows = await ask(
    send,
    `SELECT schema_name FROM information_schema.schemata ORDER BY schema_name LIMIT ${MAX_DATABASES + 1}`,
  );
  if (rows.length > MAX_DATABASES) throw new GreptimedbError("byte-budget-refusal", TOO_MANY_DATABASES);
  return rows.map((row) => textOf(row, "schema_name"));
}

/** `current` is the database of the connection, which may have its catalog in front. */
export async function listDatabases(send: Send, current: string): Promise<readonly Container[]> {
  return (await databaseNames(send)).map((name) => ({
    ...{ path: [name], name, level: 0 },
    isSessionDefault: name === current || `greptime-${name}` === current,
  }));
}

/**
 * The database of a flow, which has none of its own: that of the table it writes to, `catalog.database.table`. Each
 * name may hold a dot, so the longest database that fits is meant.
 */
function databaseOfFlow(row: JsonObject, databases: readonly string[]): string {
  const [catalog, sink] = [`${textOf(row, "table_catalog")}.`, textOf(row, "sink_table_name")];
  const rest = sink.startsWith(catalog) ? sink.slice(catalog.length) : sink;
  const fitting = databases.filter((name) => rest.startsWith(`${name}.`));
  return fitting.reduce((longest, name) => (name.length > longest.length ? name : longest), "") || DEFAULT_DATABASE;
}

async function flowNames(send: Send, database: string): Promise<readonly string[]> {
  const rows = await ask(
    send,
    `SELECT flow_name, table_catalog, sink_table_name FROM information_schema.flows ORDER BY flow_name LIMIT ${MAX_OBJECTS + 1}`,
  );
  if (rows.length > MAX_OBJECTS) throw new GreptimedbError("byte-budget-refusal", tooMany("flow"));
  if (rows.length === 0) return [];
  const databases = await databaseNames(send);
  return rows.filter((row) => databaseOfFlow(row, databases) === database).map((row) => textOf(row, "flow_name"));
}

/** The names of the tables or the views of `database`, by their names. */
async function relationNames(send: Send, database: string, kind: "table" | "view"): Promise<readonly string[]> {
  const rows = await ask(
    send,
    `SELECT table_name FROM information_schema.tables WHERE table_schema = ${asText(database)} AND table_type ${kind === "view" ? "=" : "<>"} 'VIEW' ORDER BY table_name LIMIT ${MAX_OBJECTS + 1}`,
  );
  if (rows.length > MAX_OBJECTS) throw new GreptimedbError("byte-budget-refusal", tooMany(kind));
  return rows.map((row) => textOf(row, "table_name"));
}

const namesOf = (send: Send, database: string, kind: Kind): Promise<readonly string[]> =>
  kind === "flow" ? flowNames(send, database) : relationNames(send, database, kind);

export async function countObjects(send: Send, database: string): Promise<Readonly<Record<Kind, KindCount>>> {
  const flows = async (): Promise<KindCount> => {
    try {
      return { count: (await flowNames(send, database)).length };
    } catch (error) {
      if (!isRefusal(error) && !(error instanceof GreptimedbError && error.kind === "byte-budget-refusal")) throw error;
      return { unavailable: error.message };
    }
  };
  const [types, flow] = await Promise.all([
    ask(
      send,
      `SELECT table_type, count(*) AS n FROM information_schema.tables WHERE table_schema = ${asText(database)} GROUP BY table_type`,
    ),
    flows(),
  ]);
  const countOf = (kind: "table" | "view"): KindCount => {
    const those = types.filter((row) => (textOf(row, "table_type") === "VIEW") === (kind === "view"));
    const count = those.reduce((sum, row) => sum + (figureOf(row.n) ?? 0), 0);
    return count > MAX_OBJECTS ? { unavailable: tooMany(kind) } : { count };
  };
  return { table: countOf("table"), view: countOf("view"), flow };
}

export async function listObjects(send: Send, database: string, kind: Kind): Promise<readonly DatabaseObject[]> {
  return (await namesOf(send, database, kind)).map((name) => ({ path: [database, name], name, kind }));
}

function columnOf(row: JsonObject): ColumnSchema {
  const key = textOf(row, "column_key");
  const fallback = row.column_default;
  return {
    name: textOf(row, "column_name"),
    type: textOf(row, "data_type"),
    nullable: row.is_nullable === "YES",
    // The primary key and the time name a row together.
    isPrimary: key === "PRI" || key === "TIME INDEX",
    ...(typeof fallback === "string" ? { defaultExpression: fallback } : {}),
  };
}

/** The indexes of one table, whose rows come by the name of the index and the place of the column in it. */
function indexesOf(rows: readonly JsonObject[]): readonly IndexSchema[] {
  const found = new Map<string, IndexSchema>();
  for (const row of rows) {
    const name = textOf(row, "index_name");
    const index = found.get(name) ?? {
      ...{ name, columns: [], unique: false },
      // No statement drops these two.
      ...(name === "PRIMARY" || name === "TIME INDEX" ? { constraint: "primary-key" as const } : {}),
    };
    index.columns.push(textOf(row, "column_name"));
    found.set(name, index);
  }
  return [...found.values()];
}

function byTable(rows: readonly JsonObject[]): ReadonlyMap<string, readonly JsonObject[]> {
  return Map.groupBy(rows, (row) => textOf(row, "table_name"));
}

/**
 * The tables of `names`, which are in the order of the server, that it answers columns for. Where they have more than
 * one call takes, those before the first that did not come whole.
 */
async function describeTables(
  send: Send,
  database: string,
  names: readonly string[],
): Promise<{ readonly details: readonly ObjectDetail[]; readonly isCut: boolean }> {
  const where = `WHERE table_schema = ${asText(database)} AND table_name IN (${names.map(asText).join(", ")})`;
  const answers = await Promise.all([
    ask(
      send,
      `SELECT table_name, column_name, data_type, column_key, is_nullable, column_default FROM information_schema.columns ${where} ORDER BY table_name, ordinal_position LIMIT ${MAX_COLUMNS + 1}`,
    ),
    ask(
      send,
      `SELECT table_name, index_name, column_name FROM information_schema.statistics ${where} ORDER BY table_name, index_name, seq_in_index LIMIT ${MAX_COLUMNS + 1}`,
    ),
  ]);
  const cuts = answers.flatMap((rows) => {
    const last = rows[MAX_COLUMNS];
    return last === undefined ? [] : [names.indexOf(textOf(last, "table_name"))];
  });
  const [columns, indexes] = answers.map(byTable) as [ReturnType<typeof byTable>, ReturnType<typeof byTable>];
  const whole = names.slice(0, Math.min(names.length, ...cuts));
  const details = whole.flatMap((name) => {
    const own = columns.get(name);
    if (own === undefined) return [];
    const path = [database, name];
    return [{ path, columns: own.map(columnOf), indexes: indexesOf(indexes.get(name) ?? []), foreignKeys: [] }];
  });
  return { details, isCut: cuts.length > 0 };
}

/** A view's columns, which only a read of it names. */
async function describeView(send: Send, database: string, name: string): Promise<ObjectDetail> {
  const { columns } = tableOf(
    await send({ sql: `SELECT * FROM ${asIdentifier(database)}.${asIdentifier(name)} LIMIT 0` }),
  );
  return {
    path: [database, name],
    columns: columns.map((column) => ({ ...column, nullable: true, isPrimary: false })),
    indexes: [],
    foreignKeys: [],
  };
}

export async function describeOne(send: Send, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  const [database, name] = placeOf(path);
  if (kind === "view") return describeView(send, database, name);
  const { details, isCut } = await describeTables(send, database, [name]);
  const [detail] = details;
  if (isCut) throw new GreptimedbError("byte-budget-refusal", TOO_MANY_COLUMNS);
  if (detail === undefined) throw new GreptimedbError("query", NO_TABLE);
  return detail;
}

/**
 * The views of `names`. One the server refuses is left out, since a table under it may be gone; where it refuses every
 * one, that is the answer.
 */
async function describeViews(send: Send, database: string, names: readonly string[]): Promise<readonly ObjectDetail[]> {
  const answers: (ObjectDetail | GreptimedbError)[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    for (let at = next++; at < names.length; at = next++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- each of the few workers asks for one view after the other.
        answers[at] = await describeView(send, database, names[at] as string);
      } catch (error) {
        if (!isRefusal(error)) throw error;
        answers[at] = error;
      }
    }
  };
  await Promise.all(Array.from({ length: VIEWS_AT_ONCE }, work));
  const details = answers.filter((answer): answer is ObjectDetail => !(answer instanceof GreptimedbError));
  const [first] = answers;
  if (details.length === 0 && first instanceof GreptimedbError) throw first;
  return details;
}

/** The columns of the first objects of a kind. */
export async function describeAll(
  send: Send,
  database: string,
  { kind, limit = MAX_DESCRIBED }: { readonly kind: "table" | "view"; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const found = await relationNames(send, database, kind);
  const wanted = found.slice(0, limit).filter(isName);
  const details: ObjectDetail[] = [];
  const read = (reason: string): ObjectDetailBatch => ({
    details,
    truncated: {
      limit: details.length,
      reason: `Only the first ${counted(details.length)} were read. ${reason}`.trim(),
    },
  });
  for (let at = 0; at < wanted.length; at += MAX_DESCRIBED) {
    const names = wanted.slice(at, at + MAX_DESCRIBED);
    try {
      if (kind === "view") {
        // oxlint-disable-next-line no-await-in-loop -- one group after the other, so what was read stays small.
        details.push(...(await describeViews(send, database, names)));
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const tables = await describeTables(send, database, names);
      details.push(...tables.details);
      if (tables.isCut) return read(`They have more than ${counted(MAX_COLUMNS)} columns together.`);
    } catch (error) {
      if (!(error instanceof TotalPassedError) || details.length === 0) throw error;
      return read(error.message);
    }
  }
  return found.length > limit
    ? { details, truncated: { limit, reason: `Only the first ${counted(limit)} were read.` } }
    : { details };
}
