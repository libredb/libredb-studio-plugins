/**
 * The tree: the tables a key lists, flat, since an account and a Region hold no level between, each with its keys, its
 * indexes and the attributes a small sample of its items holds. A table declares the attributes of its keys and of its
 * indexes' keys and no other.
 */
import type {
  ColumnSchema,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { type JsonObject, MAX_IN_FLIGHT, type Send } from "./client";
import { byCodePoint } from "./columns";
import { DynamodbError, isPermissionRefusal, refusedBeforeSend } from "./errors";
import { notDynamodb } from "./refusals";
import { itemsOf } from "./rows";

const TABLES_PER_REQUEST = 100;
/** The most tables an account has in one Region, as the service's quotas state it. */
const MAX_TABLES = 10_000;
/** The longest name the API gives a table. */
const MAX_NAME_CHARACTERS = 255;
const MAX_DESCRIBED = 1_000;
export const SAMPLED_ITEMS = 20;

const TOO_MANY_TABLES = `This account has more than ${MAX_TABLES.toLocaleString("en-US")} tables here, more than the tree lists.`;

const NAME_TOO_LONG = `The server listed a table whose name is longer than ${MAX_NAME_CHARACTERS} characters, the most the API allows.`;

interface KeyElement {
  readonly AttributeName: string;
  readonly KeyType: string;
}

/**
 * `work` over `items`, as many at once as the connection has sockets, so none waits for one inside its own time. The
 * first failure is the answer, and no item is begun after it.
 */
export async function each<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
): Promise<readonly Result[]> {
  const results: Result[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next;
      next += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one item after another is what bounds the requests at once.
        results[at] = await work(items[at] as Item);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, worker));
  return results;
}

/** Every table's name, in code point order. */
export async function listTables(send: Send): Promise<readonly string[]> {
  const names: string[] = [];
  let last: unknown;
  do {
    // oxlint-disable-next-line no-await-in-loop -- each request goes on from the name the one before it answered.
    const { body } = await send({
      operation: "ListTables",
      body: { Limit: TABLES_PER_REQUEST, ...(last === undefined ? {} : { ExclusiveStartTableName: last }) },
      continues: last !== undefined,
    });
    const { TableNames: listed, LastEvaluatedTableName: evaluated } = body;
    if (!Array.isArray(listed) || !listed.every((name) => typeof name === "string")) throw notDynamodb(false);
    if (listed.some((name) => name.length > MAX_NAME_CHARACTERS)) throw new DynamodbError("query", NAME_TOO_LONG);
    if (names.length + listed.length > MAX_TABLES) throw new DynamodbError("query", TOO_MANY_TABLES);
    names.push(...(listed as string[]));
    // A page without a name moves nothing forward, so a key behind it would be asked for without end.
    last = listed.length === 0 ? undefined : evaluated;
  } while (last !== undefined);
  return names.sort(byCodePoint);
}

export async function countTables(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  try {
    return { table: { count: (await listTables(send)).length } };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { table: { unavailable: error.message } };
  }
}

/** The name a path of the tree holds. */
export function tableOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("A table of DynamoDB is named by its name alone. Nothing was sent.");
  }
  return name;
}

export async function describeTable(send: Send, name: string): Promise<JsonObject> {
  const { body } = await send({ operation: "DescribeTable", body: { TableName: name } });
  const { Table: table } = body;
  if (typeof table !== "object" || table === null || Array.isArray(table)) throw notDynamodb(false);
  return table as JsonObject;
}

/**
 * What `shape` makes of each named table's description, in the order of the names. A table deleted since it was listed
 * is left out, and so is one the key may not describe, since a key for some tables still lists them all; where it may
 * describe none, the refusal is thrown.
 */
export async function describeEach<Shape>(
  send: Send,
  names: readonly string[],
  shape: (name: string, table: JsonObject) => Shape,
): Promise<readonly Shape[]> {
  let refusal: DynamodbError | undefined;
  const shapes = await each(names, async (name) => {
    try {
      return [shape(name, await describeTable(send, name))];
    } catch (error) {
      if (error instanceof DynamodbError && error.code === "ResourceNotFoundException") return [];
      if (!isPermissionRefusal(error)) throw error;
      refusal ??= error;
      return [];
    }
  });
  const described = shapes.flat(1) as Shape[];
  if (refusal !== undefined && described.length === 0) throw refusal;
  return described;
}

/** The items the columns beside the keys are read from, none where the key may not read the table. */
async function sampleOf(send: Send, name: string): Promise<readonly JsonObject[]> {
  try {
    const { body } = await send({ operation: "Scan", body: { TableName: name, Limit: SAMPLED_ITEMS } });
    return itemsOf(body);
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return [];
  }
}

const isObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** The objects of a description's list, or none where the table has no such list. */
function listOf<Member extends object>(value: unknown): readonly Member[] {
  if (!Array.isArray(value)) return [];
  if (!value.every(isObject)) throw notDynamodb(false);
  return value as readonly Member[];
}

/** The secondary indexes of a table's description, the global ones first. */
export const indexesOf = (table: JsonObject): readonly JsonObject[] => [
  ...listOf<JsonObject>(table.GlobalSecondaryIndexes),
  ...listOf<JsonObject>(table.LocalSecondaryIndexes),
];

function detailOf(name: string, table: JsonObject, sample: readonly JsonObject[]): ObjectDetail {
  const declared = new Map(
    listOf<{ readonly AttributeName: string; readonly AttributeType: string }>(table.AttributeDefinitions).map(
      ({ AttributeName, AttributeType }) => [AttributeName, AttributeType],
    ),
  );
  const elements = listOf<KeyElement>(table.KeySchema);
  // The partition key first, whatever the answer's order, since a generated query takes the first column for it.
  const keys = [
    ...elements.filter(({ KeyType }) => KeyType === "HASH"),
    ...elements.filter(({ KeyType }) => KeyType !== "HASH"),
  ].map(({ AttributeName }) => AttributeName);
  const isKey = new Set(keys);
  const seen = new Map<string, Set<string>>();
  for (const item of sample) {
    for (const [attribute, value] of Object.entries(item)) {
      if (!isObject(value)) throw notDynamodb(false);
      const types = seen.get(attribute) ?? new Set();
      for (const type of Object.keys(value as object)) types.add(type);
      seen.set(attribute, types);
    }
  }
  const others = [...new Set([...declared.keys(), ...seen.keys()])]
    .filter((attribute) => !isKey.has(attribute))
    .sort(byCodePoint);
  const column = (attribute: string, isPrimary: boolean): ColumnSchema => {
    const type = declared.get(attribute);
    const known = { name: attribute, nullable: !isPrimary, isPrimary };
    return type === undefined
      ? { ...known, type: [...(seen.get(attribute) ?? [])].sort().join(" | "), provenance: "sampled" }
      : { ...known, type };
  };
  return {
    path: [name],
    columns: [...keys.map((key) => column(key, true)), ...others.map((other) => column(other, false))],
    indexes: indexesOf(table).map(({ IndexName, KeySchema }): IndexSchema => ({
      name: String(IndexName),
      columns: listOf<KeyElement>(KeySchema).map(({ AttributeName }) => AttributeName),
      unique: false,
    })),
    foreignKeys: [],
  };
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const name = tableOf(path);
  const [table, sample] = await Promise.all([describeTable(send, name), sampleOf(send, name)]);
  return detailOf(name, table, sample);
}

/** Every table by its declared attributes alone: a sample of each would be billed for tables nobody opened. */
export async function describeAll(send: Send, limit = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const names = await listTables(send);
  return {
    details: await describeEach(send, names.slice(0, limit), (name, table) => detailOf(name, table, [])),
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${limit.toLocaleString("en-US")} tables by name are described.` } }
      : {}),
  };
}
