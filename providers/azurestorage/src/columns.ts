/**
 * The columns of rows that share no schema: those a read always has, then each name in the order it first appears. A
 * column states the types of the rows that came with the answer that brought it, so a later row may hold another one.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { AzureError } from "./errors";

export interface Cell {
  readonly value: unknown;
  /** Undefined for a value that is none. */
  readonly type: string | undefined;
}

/** A row by the names of its columns. */
export type Cells = ReadonlyMap<string, Cell>;

const MAX_COLUMNS = 1_000;
const TOO_MANY = "These entities have more than 1,000 different properties. Name the ones to read in select.";

/** Several types as one word, in the order of their names. */
export const typeWord = (types: Iterable<string>): string => [...types].sort().join(" | ");

export interface Columns {
  /** Takes the names of `rows`, and answers the columns they bring. */
  add(rows: Iterable<Cells>): readonly Column[];
  /** The values of `row` under the columns so far, undefined for one it does not have. */
  row(row: Cells): readonly unknown[];
}

export function createColumns(first: readonly string[] = []): Columns {
  /** The place of each name. */
  const places = new Map<string, number>();
  return {
    add(rows) {
      const brought = new Map<string, Set<string>>();
      for (const row of rows) {
        for (const [name, { type }] of row) {
          if (places.has(name)) continue;
          let types = brought.get(name);
          if (types === undefined) brought.set(name, (types = new Set()));
          if (type !== undefined) types.add(type);
        }
        if (places.size + brought.size > MAX_COLUMNS) throw new AzureError("byte-budget-refusal", TOO_MANY);
      }
      const names = [...first.filter((name) => brought.has(name)), ...brought.keys()];
      return [...new Set(names)].map((name) => {
        places.set(name, places.size);
        const types = brought.get(name) as ReadonlySet<string>;
        return types.size === 0 ? { name } : { name, type: typeWord(types) };
      });
    },
    row(row) {
      const values: unknown[] = Array(places.size).fill(undefined);
      for (const [name, { value }] of row) values[places.get(name) as number] = value;
      return values;
    },
  };
}
