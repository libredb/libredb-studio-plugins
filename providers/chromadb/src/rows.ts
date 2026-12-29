/**
 * Records as the rows of a result. The server answers a list for each part of the records, all of one length; a row is
 * the entries at one place, each metadata key a cell, and a key a record lacks no cell.
 */
import type { JsonCellText } from "@libredb/provider-sdk/calls";
import { isObject, memberOf } from "./answer";
import { columnOf, hasColumn } from "./columns";
import { ChromadbError, notChroma } from "./errors";
import { cellOf } from "./values";

/** A record by the columns it has. */
export type Row = ReadonlyMap<string, unknown>;

export interface Records {
  /** The records' ids, in the order of `rows`. */
  readonly ids: readonly string[];
  readonly rows: readonly Row[];
  /** The most metadata keys one of them has that are too long for a column. */
  readonly leftOut: number;
}

/** The members of an answer with their columns, in the order a row shows them. */
const PARTS = [
  ["distances", "distance"],
  ["documents", "document"],
  ["uris", "uri"],
  ["embeddings", "embedding"],
] as const;

function texts(value: unknown, most: number): readonly string[] {
  if (!Array.isArray(value) || value.length > most || !value.every((id) => typeof id === "string")) throw notChroma();
  return value as string[];
}

/** The ids of an answer to `get`, which are at most `most`. */
export const idsOf = (body: unknown, most: number): readonly string[] => texts(memberOf(body, "ids"), most);

/** The records of lists that were asked for `include`, each row starting with what `first` holds. */
function recordsOf(
  listOf: (name: string) => unknown,
  include: ReadonlySet<string>,
  most: number,
  first: readonly (readonly [string, unknown])[] = [],
): Records {
  const ids = texts(listOf("ids"), most);
  const of = (name: string): readonly unknown[] => {
    const list = listOf(name);
    if (!Array.isArray(list) || list.length !== ids.length) throw notChroma();
    return list;
  };
  const parts = PARTS.filter(([name]) => include.has(name)).map(([name, column]) => [column, of(name)] as const);
  const metadatas = include.has("metadatas") ? of("metadatas") : [];
  let leftOut = 0;
  const rows = ids.map((id, at) => {
    const row = new Map<string, unknown>([...first, ["id", id]]);
    for (const [column, list] of parts) row.set(column, list[at]);
    const metadata = metadatas[at] ?? {};
    if (!isObject(metadata)) throw notChroma();
    let long = 0;
    for (const [key, value] of Object.entries(metadata)) {
      if (hasColumn(key)) row.set(columnOf(key), value);
      else long += 1;
    }
    leftOut = Math.max(leftOut, long);
    return row;
  });
  return { ids, rows, leftOut };
}

/** The records of an answer to `get`, which are at most `most`. */
export const recordsOfGet = (body: unknown, include: ReadonlySet<string>, most: number): Records =>
  recordsOf((name) => memberOf(body, name), include, most);

/** The rows of an answer to `query`, embedding by embedding, nearest first as the server sent them. */
export function rowsOfQuery(
  body: unknown,
  include: ReadonlySet<string>,
  { embeddings, results }: { readonly embeddings: number; readonly results: number },
): Records {
  const answers = memberOf(body, "ids");
  if (!Array.isArray(answers) || answers.length !== embeddings) throw notChroma();
  const each = answers.map((_, at) => {
    const listOf = (name: string): unknown => {
      const lists = memberOf(body, name);
      return Array.isArray(lists) && lists.length === embeddings ? lists[at] : undefined;
    };
    return recordsOf(listOf, include, results, embeddings > 1 ? [["query", at + 1]] : []);
  });
  return {
    ids: each.flatMap(({ ids }) => ids),
    rows: each.flatMap(({ rows }) => rows),
    leftOut: Math.max(...each.map(({ leftOut }) => leftOut)),
  };
}

/** What a result says of metadata keys without a column, for a count that is not 0. */
export function keysLeftOut(count: number): readonly string[] {
  if (count === 0) return [];
  const keys = count === 1 ? "1 metadata key that is" : `${count} metadata keys that are`;
  return [
    `A record here has ${keys} longer than 1,000 characters, which ${count === 1 ? "is" : "are"} not shown as a column.`,
  ];
}

/** The most cells of rows that are held whole: a cell costs memory where a record lacks its key too. */
const MAX_CELLS = 2_000_000;
const TOO_MANY_CELLS =
  "These records and their metadata keys make more than 2,000,000 cells. Leave metadatas out of include, or lower n_results.";

/** `rows` under the columns `names`, the first of them row `firstRow` of the result; `taken` gets their cells' texts. */
export function cellsOf(
  rows: readonly Row[],
  names: readonly string[],
  firstRow: number,
  taken: JsonCellText[],
): readonly (readonly unknown[])[] {
  if (rows.length * names.length > MAX_CELLS) throw new ChromadbError("byte-budget-refusal", TOO_MANY_CELLS);
  return rows.map((row, at) =>
    names.map((name, column) => {
      if (!row.has(name)) return undefined;
      const { value, text } = cellOf(row.get(name));
      if (text !== undefined) taken.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
