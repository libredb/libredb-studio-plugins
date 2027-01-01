/** A list of the broker as a table: what each of its columns reads, and the cut of one that is too long. */
import type { JsonObject } from "./answer";
import type { Ask } from "./client";
import { listCut } from "./notices";
import { rowOf, type TypedColumn } from "./rows";
import { byCodePoint } from "./values";

/** An open connection as its requests need it: the broker's MBean name, and how a call asks. */
export interface Bridge {
  readonly broker: string;
  readonly ask: Ask;
}

export interface Table {
  readonly columns: readonly TypedColumn[];
  readonly rows: readonly (readonly unknown[])[];
  readonly notices: readonly string[];
}

/** A column of a list and the reading of its cell from an entry. */
export interface ListColumn extends TypedColumn {
  readonly read: (entry: JsonObject) => unknown;
}

export const column = (
  name: string,
  type: TypedColumn["type"],
  member: string,
  read: (value: unknown) => unknown,
): ListColumn => ({ name, type, read: (entry) => read(entry[member]) });

export interface Listing {
  readonly columns: readonly ListColumn[];
  /** What is listed, as a notice says it. */
  readonly what: string;
  readonly most: number;
}

/** One entry of a list by its columns. */
export const entryCells = (columns: readonly ListColumn[], entry: JsonObject): Readonly<Record<string, unknown>> =>
  Object.fromEntries(columns.map(({ name, read }) => [name, read(entry)]));

/** `entries` in the order of the first two columns, no more than the list shows, of `all` there are. */
export function tableOf({ columns, what, most }: Listing, entries: readonly JsonObject[], all = entries.length): Table {
  const key = (row: readonly unknown[]): string => `${String(row[0] ?? "")}\0${String(row[1] ?? "")}`;
  const rows = entries
    .slice(0, most)
    .map((entry) => rowOf(columns, entryCells(columns, entry)))
    .toSorted((a, b) => byCodePoint(key(a), key(b)));
  return { columns, rows, notices: entries.length > most ? [listCut(most, all, what)] : [] };
}
