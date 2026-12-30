/**
 * The object tree: databases, and in each what a statement reads from. One statement lists a database with what each
 * object is, and the columns of all of a kind come with one more. Functions belong to the server, so every database
 * shows the same ones.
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
import type { Send } from "./client";
import { TimeplusError, whereAnswered } from "./errors";
import { asText, databaseOf, objectOf } from "./names";

/** Each kind with the engines of its objects; a function is none of the server's tables. */
export const KINDS = Object.freeze({
  stream: ["Stream", "Random"],
  external_stream: ["ExternalStream", "ExternalTable"],
  view: ["View"],
  materialized_view: ["MaterializedView"],
  dictionary: ["Dictionary"],
  function: [],
} as const satisfies Readonly<Record<string, readonly string[]>>);
export type Kind = keyof typeof KINDS;

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError(`no kind of the manifest: ${kind}`);
  return kind as Kind;
}

/** The databases of the server's own. */
export const SYSTEM_DATABASES = "('system', 'information_schema', 'INFORMATION_SCHEMA')";
const MAX_DATABASES = 1_000;
const MAX_OBJECTS = 10_000;
const MAX_DESCRIBED = 200;
const MAX_COLUMNS = 100_000;
const TOO_MANY_DATABASES = "This server has more than 1,000 databases, more than the tree lists.";
const TOO_MANY = "This database has more than 10,000 streams and views, more than the tree lists.";
const TOO_MANY_FUNCTIONS = "This server has more than 10,000 functions of its users, more than the tree lists.";
const TOO_MANY_COLUMNS = "These objects have more than 100,000 columns together, more than the tree lists.";
const NO_SUCH_OBJECT = "This database has no object of this name.";

/** The modes of a stream that keeps one row for each key, so that its key is unique in what a read answers. */
const KEYED = new Set(["versioned_kv", "changelog_kv"]);
const ORIGINS: Readonly<Record<string, string>> = Object.freeze({
  JavaScriptUserDefined: "JavaScript",
  PythonUserDefined: "Python",
  SQLUserDefined: "SQL",
  RemoteUserDefined: "Remote",
  ExecutableUserDefined: "Executable",
});

/** The rows of a statement that asks for one more than `most`, refused where that one came. */
async function atMost(send: Send, sql: string, most: number, sentence: string): Promise<readonly JsonObject[]> {
  const rows = await ask(send, `${sql} LIMIT ${most + 1}`);
  if (rows.length > most) throw new TimeplusError("byte-budget-refusal", sentence);
  return rows;
}

export async function listDatabases(send: Send): Promise<readonly Container[]> {
  const rows = await atMost(
    send,
    `SELECT name, name = current_database() AS is_default FROM system.databases WHERE name NOT IN ${SYSTEM_DATABASES} ORDER BY name`,
    MAX_DATABASES,
    TOO_MANY_DATABASES,
  );
  return rows.map(({ name, is_default: isDefault }) => ({
    path: [String(name)],
    name: String(name),
    level: 0,
    isSessionDefault: isDefault === true || isDefault === 1,
  }));
}

interface Relation {
  readonly name: string;
  readonly kind: Kind;
  readonly mode: string;
  readonly row: JsonObject;
}

const kindOfEngine = (engine: unknown): Kind =>
  (Object.keys(KINDS) as Kind[]).find((kind) => (KINDS[kind] as readonly unknown[]).includes(engine)) ?? "stream";

/** What stands in a database. Of a definition only one word is asked for: it may hold a password. */
async function relations(send: Send, database: string): Promise<readonly Relation[]> {
  const rows = await atMost(
    send,
    `SELECT name, engine, extract(engine_full, 'mode = \\'([a-z_]+)\\'') AS mode, total_rows, total_bytes, position(create_table_query, 'query_mode') > 0 AS live FROM system.tables WHERE database = ${asText(database)} AND NOT is_temporary ORDER BY name`,
    MAX_OBJECTS,
    TOO_MANY,
  );
  return rows.map((row) => ({
    name: String(row.name),
    kind: kindOfEngine(row.engine),
    mode: String(row.mode ?? ""),
    row,
  }));
}

const functions = (send: Send): Promise<readonly JsonObject[]> =>
  atMost(
    send,
    "SELECT name, origin FROM system.functions WHERE origin != 'System' ORDER BY name",
    MAX_OBJECTS,
    TOO_MANY_FUNCTIONS,
  );

/** What `counted` answers for its kinds, or the one sentence of a bound that is passed for each of them. */
async function orUnavailable(kinds: readonly Kind[], counted: () => Promise<(kind: Kind) => number>) {
  const each = (value: (kind: Kind) => KindCount) => kinds.map((kind) => [kind, value(kind)] as const);
  try {
    const of = await counted();
    return each((kind) => ({ count: of(kind) }));
  } catch (error) {
    if (!(error instanceof TimeplusError) || error.kind !== "byte-budget-refusal") throw error;
    return each(() => ({ unavailable: error.message }));
  }
}

export async function countObjects(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const database = databaseOf(container);
  const stored = (Object.keys(KINDS) as Kind[]).filter((kind) => kind !== "function");
  const counts = await Promise.all([
    orUnavailable(stored, async () => {
      const found = await relations(send, database);
      return (kind) => found.filter((each) => each.kind === kind).length;
    }),
    orUnavailable(["function"], async () => {
      const { length } = await functions(send);
      return () => length;
    }),
  ]);
  return Object.fromEntries(counts.flat());
}

/** The materialized views that have failed. A server that refuses to say leaves them without a word. */
async function failedViews(send: Send, database: string): Promise<ReadonlySet<unknown>> {
  const rows = await whereAnswered(
    ask(send, `SELECT name FROM system.v_failed_mat_views WHERE database = ${asText(database)} LIMIT ${MAX_OBJECTS}`),
  );
  return new Set(rows?.map(({ name }) => name));
}

/** What the tree says of an object beside its name, or undefined where there is nothing to say. */
function statusOf({ kind, mode, row }: Relation, hasFailed: boolean): string | undefined {
  if (hasFailed) return "failed";
  if (kind === "view") return row.live === true || row.live === 1 ? "waits for new rows" : undefined;
  if (row.engine === "Random") return "random";
  if (!(KINDS[kind] as readonly unknown[]).includes(row.engine)) return String(row.engine);
  return kind !== "stream" || mode === "" || mode === "append" ? undefined : mode;
}

export async function listObjects(
  send: Send,
  container: readonly string[],
  kind: Kind,
): Promise<readonly DatabaseObject[]> {
  const database = databaseOf(container);
  if (kind === "function") {
    return (await functions(send)).map(({ name, origin }) => ({
      path: [database, String(name)],
      name: String(name),
      kind,
      status: ORIGINS[String(origin)] ?? String(origin),
    }));
  }
  const found = (await relations(send, database)).filter((each) => each.kind === kind);
  const failed = kind === "materialized_view" && found.length > 0 ? await failedViews(send, database) : new Set();
  return found.map((each) => {
    const [rowCount, sizeBytes] = [figureOf(each.row.total_rows), figureOf(each.row.total_bytes)];
    const status = statusOf(each, failed.has(each.name));
    return {
      path: [database, each.name],
      name: each.name,
      kind,
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(status === undefined ? {} : { status }),
    };
  });
}

/** The columns and the indexes of some objects of a database, by name. */
async function detailsOf(
  send: Send,
  database: string,
  wanted: readonly Pick<Relation, "name" | "mode">[],
): Promise<ReadonlyMap<string, ObjectDetail>> {
  if (wanted.length === 0) return new Map();
  const where = `WHERE database = ${asText(database)} AND table IN (${wanted.map(({ name }) => asText(name)).join(", ")})`;
  const [columns, indices] = await Promise.all([
    atMost(
      send,
      `SELECT table, name, type, default_expression, is_in_primary_key FROM system.columns ${where} ORDER BY table, position`,
      MAX_COLUMNS,
      TOO_MANY_COLUMNS,
    ),
    atMost(
      send,
      `SELECT table, name, expr FROM system.data_skipping_indices ${where} ORDER BY table, name`,
      MAX_COLUMNS,
      TOO_MANY_COLUMNS,
    ),
  ]);
  const [columnsBy, indicesBy] = [columns, indices].map((rows) => Map.groupBy(rows, ({ table }) => table));
  return new Map(
    wanted.map(({ name, mode }) => [
      name,
      {
        path: [database, name],
        columns: (columnsBy?.get(name) ?? []).map((row): ColumnSchema => {
          const type = String(row.type);
          const value = String(row.default_expression ?? "");
          return {
            name: String(row.name),
            type,
            nullable: /^(?:low_cardinality\()?nullable\(/.test(type),
            isPrimary: KEYED.has(mode) && row.is_in_primary_key === 1,
            ...(value === "" ? {} : { defaultValue: value }),
          };
        }),
        indexes: (indicesBy?.get(name) ?? []).map((row): IndexSchema => ({
          name: String(row.name),
          columns: [String(row.expr)],
          unique: false,
        })),
        foreignKeys: [],
      },
    ]),
  );
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const { database, name } = objectOf(path);
  const [row] = await ask(
    send,
    `SELECT extract(engine_full, 'mode = \\'([a-z_]+)\\'') AS mode FROM system.tables WHERE database = ${asText(database)} AND name = ${asText(name)}`,
  );
  const detail = (await detailsOf(send, database, [{ name, mode: String(row?.mode ?? "") }])).get(name);
  if (detail === undefined || detail.columns.length === 0) throw new TimeplusError("query", NO_SUCH_OBJECT);
  return detail;
}

export async function describeAll(
  send: Send,
  container: readonly string[],
  kind: Kind,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const database = databaseOf(container);
  if (kind === "function") return { details: [] };
  const most = Math.min(limit, MAX_DESCRIBED);
  const found = (await relations(send, database)).filter((each) => each.kind === kind);
  const details = [...(await detailsOf(send, database, found.slice(0, most))).values()];
  const reason = `Only the first ${most.toLocaleString("en-US")} were read.`;
  return { details, ...(found.length > most ? { truncated: { limit: most, reason } } : {}) };
}
