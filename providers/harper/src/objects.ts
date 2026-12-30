/**
 * The object tree: databases, and in each its tables. All of it comes from one answer that describes every table the
 * user may see. A name may be one that every object has a member of, so an answer is read by its own entries alone.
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
import { isObject, type JsonObject, memberAt, objectIn, textOf } from "./answer";
import type { Send } from "./client";
import { HarperError, notHarper } from "./errors";

const KIND = "table";
/** How many tables one describe of many reads. */
const MAX_DESCRIBED = 10_000;
const NO_DATABASE = "This server has no database of this name, or this user may not see it.";

export interface Database {
  readonly name: string;
  /** Each table's name with what the server says of it. */
  readonly tables: readonly (readonly [string, unknown])[];
}

/** The kind the tree asks for, which Studio takes from the manifest. */
export function requireKind(kind: string): void {
  if (kind !== KIND) throw new TypeError(`no kind of the manifest: ${kind}`);
}

const byName = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]): number =>
  left < right ? -1 : Number(left > right);

/** The databases of an answer that describes them all, by name. */
export function databasesIn(body: unknown): readonly Database[] {
  return Object.entries(objectIn(body))
    .toSorted(byName)
    .map(([name, tables]) => ({ name, tables: Object.entries(objectIn(tables)).toSorted(byName) }));
}

export const readTree = async (send: Send): Promise<readonly Database[]> =>
  databasesIn(await send({ ask: "describeAll" }));

export const listContainers = async (send: Send): Promise<readonly Container[]> =>
  (await readTree(send)).map(({ name }) => ({ path: [name], name, level: 0 }));

/** The tables of the database at `path`. */
async function tablesAt(send: Send, path: readonly string[]): Promise<Database> {
  const found = (await readTree(send)).find(({ name }) => name === path[0]);
  if (found === undefined) throw new HarperError("query", NO_DATABASE);
  return found;
}

export const countObjects = async (
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<typeof KIND, KindCount>>> => ({
  table: { count: (await tablesAt(send, container)).tables.length },
});

export async function listObjects(send: Send, container: readonly string[]): Promise<readonly DatabaseObject[]> {
  const { name: database, tables } = await tablesAt(send, container);
  return tables.map(([name]) => ({ path: [database, name], name, kind: KIND }));
}

const nameOf = (attribute: unknown): string => {
  const name = textOf(memberAt(attribute, "attribute"));
  if (name === undefined) throw notHarper();
  return name;
};

function columnOf(attribute: JsonObject, key: unknown): ColumnSchema {
  const name = nameOf(attribute);
  const isPrimary = name === key;
  return {
    name,
    // A table without a type of its own has met the attribute and says nothing of its values.
    type: textOf(attribute.type) ?? "any",
    nullable: !isPrimary && attribute.nullable !== false,
    isPrimary,
  };
}

const indexOf = (attribute: JsonObject): IndexSchema => {
  const name = nameOf(attribute);
  return { name, columns: [name], unique: false };
};

/** Whether an attribute is indexed. The member is `true`, or an object that says how. */
const isIndexed = ({ indexed }: JsonObject): boolean => indexed === true || isObject(indexed);

function detailOf(path: readonly string[], table: unknown): ObjectDetail {
  const attributes = memberAt(table, "attributes");
  if (!Array.isArray(attributes) || !attributes.every(isObject)) throw notHarper();
  const key = memberAt(table, "primary_key");
  return {
    path,
    columns: attributes.map((attribute) => columnOf(attribute, key)),
    indexes: attributes.filter(isIndexed).map(indexOf),
    foreignKeys: [],
  };
}

/** How many attributes of a table are indexed, 0 where the server says it in another form. */
export function indexesOf(table: unknown): number {
  const attributes = memberAt(table, "attributes");
  return Array.isArray(attributes) ? attributes.filter((each) => isObject(each) && isIndexed(each)).length : 0;
}

/** What the server says of the table at `path`. */
export async function describedTable(send: Send, path: readonly string[]): Promise<JsonObject> {
  const [database = "", table = ""] = path;
  return objectIn(await send({ ask: "describeTable", database, table }));
}

export const describeOne = async (send: Send, path: readonly string[]): Promise<ObjectDetail> =>
  detailOf(path, await describedTable(send, path));

/** The columns and indexes of the tables of a database. One in another form is left out: its own describe says why. */
export async function describeMany(
  send: Send,
  container: readonly string[],
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const { name: database, tables } = await tablesAt(send, container);
  const read = tables.slice(0, Math.min(limit, MAX_DESCRIBED));
  const details = read.flatMap(([name, table]) => {
    try {
      return [detailOf([database, name], table)];
    } catch (error) {
      if (error instanceof HarperError) return [];
      throw error;
    }
  });
  if (read.length === tables.length) return { details };
  return {
    details,
    truncated: {
      limit: read.length,
      reason: `Only the first ${read.length.toLocaleString("en-US")} of ${tables.length.toLocaleString("en-US")} were read.`,
    },
  };
}
