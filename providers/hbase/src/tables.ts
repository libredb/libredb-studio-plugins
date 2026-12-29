/** What the server says of its namespaces, their tables and the families of one, for the editor, the tree and the panels. */
import { type Answer, MAX_IN_FLIGHT, type Send } from "./client";
import { familiesIn, namespacesIn, tablesIn } from "./answers";
import type { ColumnName } from "./command";
import { hasStatus, HBaseError } from "./errors";

const NO_NAMESPACE = "There is no namespace of this name.";
const NO_FAMILY = "This table has no such column family. describe lists them.";

export const DEFAULT_NAMESPACE = "default";
/** The namespace HBase keeps for itself. */
export const OWN_NAMESPACE = "hbase";

/** The name a request gives a table: the default namespace is left out. */
export const fullName = (namespace: string, table: string): string =>
  namespace === DEFAULT_NAMESPACE ? table : `${namespace}:${table}`;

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

const place = (namespace: string): number =>
  namespace === DEFAULT_NAMESPACE ? 0 : namespace === OWN_NAMESPACE ? 2 : 1;
const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Every namespace, the default one first and HBase's own last. */
export async function listNamespaces(send: Send): Promise<readonly string[]> {
  const names = namespacesIn((await send({ name: "namespaces" })).body);
  return [...names].sort((left, right) => place(left) - place(right) || byName(left, right));
}

/** The tables of a namespace by name, or undefined where there is no such namespace, which the server does not tell. */
export async function tablesOf(send: Send, namespace: string): Promise<readonly string[] | undefined> {
  try {
    return [...tablesIn((await send({ name: "tables", namespace })).body)].sort(byName);
  } catch (error) {
    if (!hasStatus(error, 500) || (await listNamespaces(send)).includes(namespace)) throw error;
    return undefined;
  }
}

export async function listTables(send: Send, namespace: string): Promise<readonly string[]> {
  const names = await tablesOf(send, namespace);
  if (names === undefined) throw new HBaseError("query", NO_NAMESPACE);
  return names;
}

export const schemaOf = (send: Send, table: string): Promise<Answer> => send({ name: "schema", table });

/** Holds that `table` is there and has the families of `columns`. */
export async function checkColumns(send: Send, table: string, columns: readonly ColumnName[]): Promise<void> {
  const families = new Set(familiesIn((await schemaOf(send, table)).body).map(({ name }) => name));
  if (columns.some(({ family }) => !families.has(family.toString("utf8")))) throw new HBaseError("query", NO_FAMILY);
}
