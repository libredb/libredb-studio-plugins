/**
 * The tree: the namespaces, and in each its tables. A table declares its row and its column families. The columns inside
 * a family belong to each row, so those of the first rows are shown beside them, without their values.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { cellsIn, familiesIn } from "./answers";
import { shownBytes } from "./bytes";
import type { Send } from "./client";
import { NAMESPACE_NAME, TABLE_NAME } from "./command";
import { hasStatus, HBaseError, isOfOneAnswer, refusedBeforeSend } from "./errors";
import { NAMES_ALONE } from "./filters";
import type { ScanRequest } from "./requests";
import { columnOf } from "./rows";
import { each, fullName, listNamespaces, listTables, schemaOf } from "./tables";

const KIND = "table";
const MAX_DESCRIBED = 200;
/** The batches of a sample, each with cells of one row, and the most names taken of them. */
const SAMPLED_BATCHES = 20;
const BATCH_CELLS = 100;
const MAX_NAMES = 200;

const NOT_A_TABLE = "A table of HBase is named by its namespace and its name. Nothing was sent.";
const NOT_A_NAMESPACE = "This is no name a namespace of HBase can have. Nothing was sent.";
const NO_KIND = "HBase has tables alone. Nothing was sent.";

export async function listContainers(send: Send): Promise<readonly Container[]> {
  return (await listNamespaces(send)).map((name) => ({ path: [name], name, level: 0 }));
}

function namespaceOf(container: readonly string[]): string {
  const [name = "", ...rest] = container;
  if (rest.length > 0 || !NAMESPACE_NAME.test(name)) throw refusedBeforeSend(NOT_A_NAMESPACE);
  return name;
}

/** The name a request gives the table at `path`. */
export function tableAt(path: readonly string[], kind: string): string {
  if (kind !== KIND) throw refusedBeforeSend(NO_KIND);
  const [namespace = "", table = "", ...rest] = path;
  if (rest.length > 0 || !NAMESPACE_NAME.test(namespace) || table.includes(":") || !TABLE_NAME.test(table)) {
    throw refusedBeforeSend(NOT_A_TABLE);
  }
  return fullName(namespace, table);
}

export async function countObjects(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  return { [KIND]: { count: (await listTables(send, namespaceOf(container))).length } };
}

export async function listObjects(
  send: Send,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  if (kind !== KIND) throw refusedBeforeSend(NO_KIND);
  const namespace = namespaceOf(container);
  return (await listTables(send, namespace)).map((name) => ({ path: [namespace, name], name, kind }));
}

/** The names of the columns in the first rows, by their bytes. */
async function sampleOf(send: Send, table: string): Promise<readonly string[]> {
  const request: ScanRequest = {
    name: "scan",
    table,
    limit: SAMPLED_BATCHES,
    batchSize: BATCH_CELLS,
    filter: NAMES_ALONE,
  };
  try {
    const { body } = await send(request);
    const columns = new Map<string, Buffer>();
    for (const cell of cellsIn(body, SAMPLED_BATCHES * BATCH_CELLS)) {
      const column = columnOf(cell);
      columns.set(column.toString("latin1"), column);
    }
    return [...columns.values()].sort(Buffer.compare).slice(0, MAX_NAMES).map(shownBytes);
  } catch (error) {
    // The families stand without a sample. The editor and the source of the table say why it cannot be read.
    if (!isOfOneAnswer(error)) throw error;
    return [];
  }
}

function detailOf(path: readonly string[], families: readonly string[], sampled: readonly string[]): ObjectDetail {
  const column = (name: string, type: string): ColumnSchema => ({ name, type, nullable: true, isPrimary: false });
  return {
    path,
    columns: [
      { name: "row", type: "row key", nullable: false, isPrimary: true },
      ...families.map((name) => column(name, "column family")),
      ...sampled.map((name): ColumnSchema => ({ ...column(name, "bytes"), provenance: "sampled" })),
    ],
    indexes: [],
    foreignKeys: [],
  };
}

const familyNames = (body: unknown): readonly string[] => familiesIn(body).map(({ name }) => name);

export async function describeObject(send: Send, path: readonly string[], kind: string): Promise<ObjectDetail> {
  const table = tableAt(path, kind);
  const [{ body }, sampled] = await Promise.all([schemaOf(send, table), sampleOf(send, table)]);
  return detailOf(path, familyNames(body), sampled);
}

/** Every table of a namespace by its families alone, so none is read for a list. */
export async function describeObjects(
  send: Send,
  container: readonly string[],
  kind: string,
  wanted = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const tables = await listObjects(send, container, kind);
  const limit = Math.min(wanted, MAX_DESCRIBED);
  let refusal: HBaseError | undefined;
  const details = await each(tables.slice(0, limit), async ({ path }) => {
    try {
      return [detailOf(path, familyNames((await schemaOf(send, tableAt(path, kind))).body), [])];
    } catch (error) {
      // One that went since it was listed, or that the user may not read, is left out.
      if (!hasStatus(error, 404) && !hasStatus(error, 403)) throw error;
      if (error.kind === "permission") refusal ??= error;
      return [];
    }
  });
  const described = details.flat();
  if (refusal !== undefined && described.length === 0) throw refusal;
  return {
    details: described,
    ...(tables.length > limit
      ? { truncated: { limit, reason: `The first ${limit.toLocaleString("en-US")} tables by name are described.` } }
      : {}),
  };
}
