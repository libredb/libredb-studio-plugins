/**
 * The rows of a statement that has ended, a page of them for each request, asked for only when the reader needs it.
 *
 * The first page of a query's result begins with the names of its columns as one more row, so it is asked for with one
 * row more than the caller wants, and that row is dropped where it is there.
 */
import { type Column, type PageBound, readerSource, type ResultSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { ANSWER_MAX_PARTS, MAX_COLUMNS } from "./answer";
import type { JsonObject, Send } from "./client";
import { AthenaError } from "./errors";
import { notAthena } from "./refusals";
import { cellOf, typeNameOf } from "./values";

/** The most rows one request answers. */
const ROWS_PER_REQUEST = 1_000;

/** The most pages without a row read one after the other: tokens that take turns would be followed without end. */
const MAX_EMPTY_PAGES = 100;

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_COLUMNS = `The result has more than ${many(MAX_COLUMNS)} columns, the most this provider reads. Select fewer columns.`;
const TOO_MANY_CELLS = `A page of this result holds more than ${many(ANSWER_MAX_PARTS)} cells, the most it may. Select fewer columns, or fewer rows with a LIMIT.`;
const NO_ROWS = `Athena answered ${MAX_EMPTY_PAGES} pages of the result in a row without a row in them, so its reading was given up.`;

interface ResultInput {
  readonly send: Send;
  readonly id: string;
  /** The kind of statement as Athena names it; the names of the columns come as a row with DML alone. */
  readonly type: string | undefined;
  readonly page: PageBound;
  /** Called once, when the result is closed. */
  readonly closed: () => void;
}

interface Page {
  readonly columns: readonly JsonObject[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly next: string | undefined;
  readonly updated: unknown;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A list an answer may leave out; anything else in its place is not Athena's. */
function listOf(value: unknown): readonly JsonObject[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw notAthena();
  return value;
}

/** A row's texts, null for a cell without one. */
function textsOf(row: JsonObject): readonly (string | null)[] {
  return listOf(row.Data).map(({ VarCharValue: text }) => {
    if (text === undefined || text === null) return null;
    if (typeof text !== "string") throw notAthena();
    return text;
  });
}

function pageOf(body: JsonObject): Page {
  const { ResultSet, NextToken: next, UpdateCount: updated } = body;
  if (!isObject(ResultSet)) throw notAthena();
  const metadata = isObject(ResultSet.ResultSetMetadata) ? ResultSet.ResultSetMetadata : {};
  return {
    columns: listOf(metadata.ColumnInfo),
    rows: listOf(ResultSet.Rows).map(textsOf),
    next: typeof next === "string" && next !== "" ? next : undefined,
    updated,
  };
}

const nameOf = ({ Name }: JsonObject): string => (typeof Name === "string" ? Name : "");

/** Whether `row` is the row of the columns' names, as they were sent. */
function isHeader(row: readonly (string | null)[] | undefined, columns: readonly JsonObject[]): boolean {
  return row !== undefined && row.length === columns.length && row.every((cell, at) => cell === nameOf(columns[at]!));
}

/** Reads the first page, which names the columns, and answers the source that reads the rest. */
export async function readResult({ send, id, type, page, closed }: ResultInput): Promise<ResultSource> {
  const hasHeader = type === "DML";
  const most = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  let left = most;

  const read = async (count: number, token?: string): Promise<Page> => {
    const { body } = await send({
      operation: "GetQueryResults",
      body: {
        QueryExecutionId: id,
        MaxResults: Math.min(ROWS_PER_REQUEST, Math.max(1, count)),
        ...(token === undefined ? {} : { NextToken: token }),
      },
    });
    const answered = pageOf(body);
    // A server that hands the same page on again would be read without end.
    if (token !== undefined && answered.next === token) throw notAthena();
    return answered;
  };

  const first = await read(hasHeader ? most + 1 : most);
  const { columns: described, updated } = first;
  if (described.length > MAX_COLUMNS) throw new AthenaError("byte-budget-refusal", TOO_MANY_COLUMNS);
  const names = uniqueFieldNames(described.map(nameOf));
  const columns = described.map((column, at): Column => {
    const shown = typeNameOf(column);
    return { name: names[at] as string, ...(shown === "" ? {} : { type: shown }) };
  });
  const types = described.map(({ Type }) => (typeof Type === "string" ? Type : ""));

  /** The rows of a page as cells, no more than the caller still wants. */
  const cellsOf = (rows: Page["rows"]): readonly (readonly unknown[])[] => {
    const wanted = rows.slice(0, left);
    // A row may leave out its cells, so the answer's own size does not bound what its rows are filled up to.
    if (wanted.length * types.length > ANSWER_MAX_PARTS) throw new AthenaError("byte-budget-refusal", TOO_MANY_CELLS);
    left -= wanted.length;
    return wanted.map((row) => {
      if (row.length > types.length) throw notAthena();
      // A row may leave out its last cells: the answer of a DESCRIBE does.
      return types.map((columnType, at) => {
        const text = row[at] ?? null;
        return text === null ? null : cellOf(text, columnType);
      });
    });
  };

  let held: Page | undefined = {
    ...first,
    rows: hasHeader && isHeader(first.rows[0], described) ? first.rows.slice(1) : first.rows,
  };
  let token = first.next;
  let empty = 0;
  // Zero is what a query that changed nothing answers, so it is a count only of a statement without columns.
  const counted = Number.isSafeInteger(updated) && (columns.length === 0 || (updated as number) > 0);
  return readerSource(
    columns,
    {
      async read() {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- each page goes on from the token the one before it answered.
          const { rows, next }: Page = held ?? (await read(left, token));
          held = undefined;
          token = next;
          const cells = cellsOf(rows);
          const done = next === undefined || left <= 0;
          if (cells.length > 0 || done) {
            empty = 0;
            return { rows: cells, done };
          }
          empty += 1;
          if (empty === MAX_EMPTY_PAGES) throw new AthenaError("connection", NO_ROWS);
        }
      },
      async close() {
        // The statement is over, so nothing is told the server: the next page is simply not asked for.
        held = undefined;
        closed();
      },
    },
    counted ? { rowCount: updated as number } : {},
  );
}
