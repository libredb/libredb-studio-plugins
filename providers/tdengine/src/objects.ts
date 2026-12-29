/**
 * The tree: every database the user may see, each with its supertables, subtables, tables, streams and topics.
 *
 * A subtable stands beside its supertable and not under it, since its name in a statement is `database.subtable`. There
 * may be far more of them than a tree can show, so the first are listed by name and the count says how many there are.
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
import { refusedBeforeSend, TdengineError } from "./errors";
import { isName, nameValue, quotedName } from "./names";
import { type Read, readOne, type Row } from "./reads";

const MAX_LISTED = 10_000;
const MAX_DESCRIBED = 200;
const MAX_COLUMNS = 10_000;
const MAX_INDEXES = 1_000;
const SUBTABLE_TYPES = "('CHILD_TABLE', 'VIRTUAL_CHILD_TABLE')";
const SIZED_TYPES: ReadonlySet<string> = new Set(["VARCHAR", "NCHAR", "VARBINARY", "GEOMETRY"]);
export const TAG = "TAG";

const COUNT = (count: number): string => count.toLocaleString("en-US");

export interface ObjectPlace {
  readonly database: string;
  readonly name: string;
}

interface Kind {
  readonly plural: string;
  /** The statement that lists the objects of a database, at most `limit` of them: a name and what `status` reads. */
  readonly list: (database: string, limit: number) => string;
  readonly status?: (value: unknown) => string | undefined;
}

const virtualOf = (isVirtual: boolean): string | undefined => (isVirtual ? "virtual" : undefined);

const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  [
    "supertable",
    {
      plural: "supertables",
      list: (database, limit) =>
        `SELECT stable_name, isvirtual FROM information_schema.ins_stables WHERE db_name = ${database} ORDER BY stable_name LIMIT ${limit}`,
      status: (value) => virtualOf(value === true),
    },
  ],
  [
    "subtable",
    {
      plural: "subtables",
      list: (database, limit) =>
        `SELECT table_name, type FROM information_schema.ins_tables WHERE db_name = ${database} AND type IN ${SUBTABLE_TYPES} ORDER BY table_name LIMIT ${limit}`,
      status: (value) => virtualOf(value === "VIRTUAL_CHILD_TABLE"),
    },
  ],
  [
    "table",
    {
      plural: "tables",
      list: (database, limit) =>
        `SELECT table_name, type FROM information_schema.ins_tables WHERE db_name = ${database} AND type NOT IN ${SUBTABLE_TYPES} ORDER BY table_name LIMIT ${limit}`,
      status: (value) => virtualOf(value === "VIRTUAL_NORMAL_TABLE"),
    },
  ],
  [
    "stream",
    {
      plural: "streams",
      list: (database, limit) =>
        `SELECT stream_name, \`status\` FROM information_schema.ins_streams WHERE db_name = ${database} ORDER BY stream_name LIMIT ${limit}`,
      status: (value) => (typeof value === "string" && value !== "" && value !== "Running" ? value : undefined),
    },
  ],
  [
    "topic",
    {
      plural: "topics",
      list: (database, limit) =>
        `SELECT topic_name FROM information_schema.ins_topics WHERE db_name = ${database} ORDER BY topic_name LIMIT ${limit}`,
    },
  ],
]);

function kindOf(kind: string): Kind {
  const found = KINDS.get(kind);
  if (found === undefined) throw refusedBeforeSend("The tree of TDengine holds no such kind. Nothing was sent.");
  return found;
}

/** The one database a container is. */
function databaseOf(container: readonly string[]): string {
  const [database, ...rest] = container;
  if (database === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of TDengine holds databases and no level under one. Nothing was sent.");
  }
  return database;
}

/** The two parts of an object's path. */
export function placeOf(path: readonly string[]): ObjectPlace {
  const [database, name, ...rest] = path;
  if (database === undefined || name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of TDengine is named by its database and its own name. Nothing was sent.");
  }
  return { database, name };
}

/** The object as a statement names it. */
export function qualified({ database, name }: ObjectPlace): string {
  return `${quotedName(database)}.${quotedName(name)}`;
}

/** A whole number, however large, or undefined for anything else. */
export function countOf(value: unknown): number | undefined {
  const count = typeof value === "string" && /^\d{1,20}$/.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

export async function listContainers(read: Read, database: string | undefined): Promise<TreeContainersAnswer> {
  const { rows } = await read(
    `SELECT name FROM information_schema.ins_databases ORDER BY name LIMIT ${MAX_LISTED + 1}`,
    MAX_LISTED + 1,
  );
  if (rows.length > MAX_LISTED) {
    throw new TdengineError(
      "query",
      `This server has more than ${COUNT(MAX_LISTED)} databases, more than the tree lists.`,
    );
  }
  const names = rows.map(([name]) => name).filter(isName);
  return {
    containers: names.map((name) => ({
      path: [name],
      name,
      level: 0,
      ...(name === database ? { isSessionDefault: true } : {}),
    })),
  };
}

const tooMany = ({ plural }: Kind): string =>
  `This database has more than ${COUNT(MAX_LISTED)} ${plural}, more than the tree lists.`;

/** The names of a kind's objects with what tells their status, or a failure where there are more than the tree lists. */
async function rowsOfKind(read: Read, database: string, id: string): Promise<readonly Row[]> {
  const kind = kindOf(id);
  const most = id === "subtable" ? MAX_LISTED : MAX_LISTED + 1;
  const { rows } = await read(kind.list(nameValue(database), most), most);
  if (rows.length > MAX_LISTED) throw new TdengineError("query", tooMany(kind));
  return rows.filter(([name]) => isName(name));
}

export async function countSubtables(read: Read, database: string, supertable?: string): Promise<number | undefined> {
  const of = supertable === undefined ? "" : ` AND stable_name = ${nameValue(supertable)}`;
  return countOf(
    await readOne(
      read,
      `SELECT count(*) FROM information_schema.ins_tables WHERE db_name = ${nameValue(database)} AND type IN ${SUBTABLE_TYPES}${of}`,
    ),
  );
}

async function countOfKind(read: Read, database: string, id: string): Promise<KindCount> {
  if (id !== "subtable") return { count: (await rowsOfKind(read, database, id)).length };
  const count = await countSubtables(read, database);
  if (count === undefined) return { unavailable: "The server answered no number of subtables." };
  if (count <= MAX_LISTED) return { count };
  return {
    count: MAX_LISTED,
    sampledFrom: `the first ${COUNT(MAX_LISTED)} of ${COUNT(count)} subtables by name; SELECT TAGS tbname, ... FROM <supertable> in the editor finds the rest`,
  };
}

/** Whether a failure is the server's word on one statement, after which the session goes on. */
export function isAnswer(error: unknown): error is TdengineError {
  return error instanceof TdengineError && (error.code !== undefined || error.kind === "query");
}

export async function countObjects(
  read: Read,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const database = databaseOf(container);
  const counts: Record<string, KindCount> = {};
  for (const id of KINDS.keys()) {
    try {
      counts[id] = await countOfKind(read, database, id);
    } catch (error) {
      if (!isAnswer(error)) throw error;
      counts[id] = { unavailable: error.message };
    }
  }
  return counts;
}

export async function listObjects(
  read: Read,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const database = databaseOf(container);
  const { status: statusOf } = kindOf(kind);
  return (await rowsOfKind(read, database, kind)).map(([name, told]) => {
    const status = statusOf?.(told);
    return {
      path: [database, name as string],
      name: name as string,
      kind,
      ...(status === undefined ? {} : { status }),
    };
  });
}

/** What DESCRIBE says of a column: its name, its type, its bytes and a note such as TAG. */
export interface Described {
  readonly name: string;
  readonly type: string;
  readonly length: unknown;
  readonly note: string;
}

export async function describedOf(read: Read, place: ObjectPlace): Promise<readonly Described[]> {
  const { rows } = await read(`DESCRIBE ${qualified(place)}`, MAX_COLUMNS);
  return rows.flatMap(([name, type, length, note]) =>
    typeof name === "string" && typeof type === "string"
      ? [{ name, type, length, note: typeof note === "string" ? note : "" }]
      : [],
  );
}

/**
 * The columns of an object. A time is unique within one subtable alone, so a supertable has no key; the first column
 * and one that shares its key hold no null in either.
 */
function columnsOf(described: readonly Described[], kind: string): readonly ColumnSchema[] {
  return described.map(({ name, type, length, note }, at) => {
    const baseType = SIZED_TYPES.has(type) && typeof length === "number" ? `${type}(${length})` : type;
    const isKey = at === 0 || note === "COMPOSITE KEY";
    return {
      name,
      type: note === TAG ? `${baseType} TAG` : baseType,
      baseType,
      nullable: !isKey,
      isPrimary: isKey && kind !== "supertable",
    };
  });
}

async function indexesOf(read: Read, { database, name }: ObjectPlace): Promise<ObjectDetail["indexes"]> {
  try {
    const { rows } = await read(
      `SELECT index_name, column_name, index_type FROM information_schema.ins_indexes WHERE db_name = ${nameValue(database)} AND table_name = ${nameValue(name)} LIMIT ${MAX_INDEXES + 1}`,
      MAX_INDEXES + 1,
    );
    if (rows.length > MAX_INDEXES) return { unavailable: `It has more than ${COUNT(MAX_INDEXES)} indexes.` };
    return rows.flatMap(([index, column]): IndexSchema[] =>
      typeof index === "string" && typeof column === "string" && column !== ""
        ? [{ name: index, columns: [column], unique: false }]
        : [],
    );
  } catch (error) {
    if (!isAnswer(error)) throw error;
    return { unavailable: error.message };
  }
}

export async function describeOne(read: Read, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const place = placeOf(path);
  const columns = columnsOf(await describedOf(read, place), kind);
  return { path, columns, indexes: kind === "supertable" ? await indexesOf(read, place) : [], foreignKeys: [] };
}

/** One that cannot be read is left out, since it may have been dropped meanwhile. */
export async function describeAll(
  read: Read,
  {
    container,
    kind,
    limit = MAX_DESCRIBED,
  }: { readonly container: readonly string[]; readonly kind: string; readonly limit?: number },
): Promise<ObjectDetailBatch> {
  const database = databaseOf(container);
  const names = (await rowsOfKind(read, database, kind)).map(([name]) => name as string);
  const details: ObjectDetail[] = [];
  let failure: TdengineError | undefined;
  for (const name of names.slice(0, limit)) {
    try {
      details.push(await describeOne(read, [database, name], kind));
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
