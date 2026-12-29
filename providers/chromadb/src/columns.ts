/**
 * The columns of a result. Those of a record's own parts are known from the request; its metadata has no schema, so
 * each of its keys brings a column with the first part of the result that has it. No column states a type, since a key
 * may hold another one in the next record.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { ChromadbError } from "./errors";

/** The most columns of a result, and of a described collection. */
export const MAX_COLUMNS = 1_000;
const MAX_NAME = 1_000;
const TOO_MANY = "These records have more than 1,000 different metadata keys. Leave metadatas out of include.";

/** The columns a metadata key must not be taken for. */
const OWN: ReadonlySet<string> = new Set(["query", "id", "distance", "document", "uri", "embedding"]);
const PREFIX = "metadata.";

/**
 * The column of the metadata key `key`. It is read from the key alone, so a key has the same column in every result and
 * in the tree, and no two keys share one.
 */
export const columnOf = (key: string): string =>
  key === "" || OWN.has(key) || key.startsWith(PREFIX) ? `${PREFIX}${key}` : key;

/** Whether the key has a column: a longer one is left out, so that it does not fail the rest of the read. */
export const hasColumn = (key: string): boolean => key.length <= MAX_NAME;

/** `names` in the order of their characters' numbers, since the server answers a record's keys in changing order. */
export const inOrder = (names: Iterable<string>): string[] => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The columns of a record's own parts, for the parts `include` names. */
export function ownColumns(include: ReadonlySet<string>, numbersQueries: boolean): readonly string[] {
  return [
    ...(numbersQueries ? ["query"] : []),
    "id",
    ...(include.has("distances") ? ["distance"] : []),
    ...(include.has("documents") ? ["document"] : []),
    ...(include.has("uris") ? ["uri"] : []),
    ...(include.has("embeddings") ? ["embedding"] : []),
  ];
}

export interface Columns {
  /** Takes the columns of `rows` and answers those that are new. */
  add(rows: readonly ReadonlyMap<string, unknown>[]): readonly Column[];
  /** The columns so far. */
  names(): readonly string[];
}

export function createColumns(own: readonly string[]): Columns {
  const known = new Set(own);
  return {
    add(rows) {
      const brought = new Set<string>();
      for (const row of rows) {
        for (const name of row.keys()) {
          if (known.has(name) || brought.has(name)) continue;
          if (known.size + brought.size === MAX_COLUMNS) throw new ChromadbError("byte-budget-refusal", TOO_MANY);
          brought.add(name);
        }
      }
      const names = inOrder(brought);
      for (const name of names) known.add(name);
      return names.map((name) => ({ name }));
    },
    names: () => [...known],
  };
}
