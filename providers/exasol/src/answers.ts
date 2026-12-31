/**
 * The answers of the server by their form: what each command's answer has to hold, and that its numbers agree with
 * each other. What does not is no answer of the protocol, and the session it came on ends.
 */
import { type CellLists, Cells, MAX_COLUMNS, Walk } from "./cells";
import { SQLSTATE_PATTERN } from "@libredb/provider-sdk/errors";
import { unreadable } from "./errors";
import type { ServerFailure } from "./refusals";

/** The most of a member that is made whole: the columns of the widest result fit into it. */
const MAX_VALUE_BYTES = 8_388_608;
/** The most rows a place in a result can be counted by. */
const MAX_ROWS = Number.MAX_SAFE_INTEGER;

export type Members = Readonly<Record<string, unknown>>;

export interface HeadColumn {
  readonly name: string;
  /** The server's word for the type. */
  readonly type: string;
  /** What the server says of the type beside its word, each only where it does. */
  readonly precision?: number;
  readonly scale?: number;
  readonly size?: number;
  readonly srid?: number;
}

/** What a statement answered with rows. */
export interface ResultHead {
  readonly columns: readonly HeadColumn[];
  /** All rows of the result. */
  readonly rows: number;
  /** What rows that did not come with the answer are asked for by. */
  readonly handle: number | undefined;
  /** The rows that came with it. */
  readonly cells: Cells;
}

/** What a statement answered: rows, or the number of rows it changed. */
export type StatementAnswer = { readonly head: ResultHead } | { readonly changed: number };

export interface Success {
  /** The small members of what a command answered. */
  readonly members: Members;
  readonly attributes: Members;
  readonly results: readonly RawResult[];
  readonly cells: CellLists | undefined;
  readonly bytes: Buffer;
}
export type Answer = { readonly failure: ServerFailure } | Success;

interface RawResult {
  readonly members: Members;
  readonly cells: CellLists | undefined;
}

export function countOf(value: unknown, most = MAX_ROWS): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= most ? value : undefined;
}

function count(value: unknown, most?: number): number {
  const read = countOf(value, most);
  if (read === undefined) throw unreadable();
  return read;
}

function isRecord(value: unknown): value is Members {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failureOf(exception: unknown): ServerFailure {
  if (!isRecord(exception)) throw unreadable();
  const { text, sqlCode } = exception;
  if (typeof text !== "string" || typeof sqlCode !== "string" || !SQLSTATE_PATTERN.test(sqlCode)) throw unreadable();
  return { code: sqlCode, text };
}

/** Readers of the members `names` that put each value into `into`. */
function small(walk: Walk, into: Record<string, unknown>, names: readonly string[]): Record<string, () => void> {
  return Object.fromEntries(names.map((name) => [name, () => void (into[name] = walk.value(MAX_VALUE_BYTES))]));
}

/** Reads one answer, whichever command it answers. */
export function readAnswer(bytes: Buffer): Answer {
  const walk = new Walk(bytes);
  const top: Record<string, unknown> = {};
  const members: Record<string, unknown> = {};
  const results: RawResult[] = [];
  let cells: CellLists | undefined;
  const result = (): void => {
    if (results.length > 0) throw unreadable();
    const own: Record<string, unknown> = {};
    let lists: CellLists | undefined;
    walk.object({
      ...small(walk, own, ["resultType", "rowCount"]),
      resultSet: () =>
        walk.object({
          ...small(walk, own, ["numColumns", "numRows", "numRowsInMessage", "resultSetHandle", "columns"]),
          data: () => void (lists = walk.cells()),
        }),
    });
    results.push({ members: own, cells: lists });
  };
  walk.object({
    ...small(walk, top, ["status", "exception", "attributes"]),
    responseData: () =>
      walk.object({
        ...small(walk, members, ["publicKeyPem", "protocolVersion", "releaseVersion", "numRows", "numResults"]),
        data: () => void (cells = walk.cells()),
        results: () => walk.list(result),
      }),
  });
  walk.end();
  if (top.status === "error") return { failure: failureOf(top.exception) };
  if (top.status !== "ok") throw unreadable();
  return { members, attributes: isRecord(top.attributes) ? top.attributes : {}, results, cells, bytes };
}

function optional(value: unknown): number | undefined {
  return value === undefined || value === null ? undefined : count(value);
}

function columnOf(column: unknown): HeadColumn {
  if (!isRecord(column) || typeof column.name !== "string" || !isRecord(column.dataType)) throw unreadable();
  const { type, ...facts } = column.dataType;
  if (typeof type !== "string") throw unreadable();
  const known = ["precision", "scale", "size", "srid"].flatMap((name) => {
    const value = optional(facts[name]);
    return value === undefined ? [] : [[name, value] as const];
  });
  return { name: column.name, type, ...Object.fromEntries(known) };
}

/** The cells of a part that states `rows` rows for `columns` columns. */
function cellsOf(bytes: Buffer, lists: CellLists | undefined, rows: number, columns: number): Cells {
  if (rows === 0 && (lists === undefined || lists.starts.length === 0)) return new Cells(bytes, [], 0);
  if (lists === undefined || lists.starts.length !== columns || lists.rows !== rows) throw unreadable();
  return new Cells(bytes, lists.starts, rows);
}

/** What the answer to a statement says. */
export function statementAnswer({ members, results, bytes }: Success): StatementAnswer {
  const [result] = results;
  if (result === undefined || members.numResults !== 1) throw unreadable();
  const { resultType, rowCount, numColumns, numRows, numRowsInMessage, resultSetHandle, columns } = result.members;
  if (resultType === "rowCount") return { changed: count(rowCount) };
  if (resultType !== "resultSet" || !Array.isArray(columns)) throw unreadable();
  const rows = count(numRows);
  const here = count(numRowsInMessage);
  const handle = optional(resultSetHandle);
  if (columns.length === 0 || columns.length !== count(numColumns, MAX_COLUMNS)) throw unreadable();
  if (here > rows || (here < rows && handle === undefined)) throw unreadable();
  return {
    head: { columns: columns.map(columnOf), rows, handle, cells: cellsOf(bytes, result.cells, here, columns.length) },
  };
}

/** The rows of the answer to a `fetch`: one at the least, and no more than the `left` ones. */
export function partOf({ members, cells, bytes }: Success, columns: number, left: number): Cells {
  const rows = count(members.numRows, left);
  if (rows === 0) throw unreadable();
  return cellsOf(bytes, cells, rows, columns);
}
