/**
 * The rows of a statement that has ended. The first ones came with its state, and every later chunk is asked for only
 * when the reader needs it, by its number: an address the server names is not followed.
 */
import { type Column, type PageBound, readerSource, type ResultSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { MAX_COLUMNS } from "./answer";
import type { JsonObject, Send } from "./client";
import { DatabricksError } from "./errors";
import { cellOf } from "./values";

/** The most chunks of one result, and of those the most in a row without a row in them. */
const MAX_CHUNKS = 10_000;
const MAX_EMPTY_CHUNKS = 100;

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_COLUMNS = `The result has more than ${many(MAX_COLUMNS)} columns, the most this package reads. Select fewer columns.`;
const NO_RESULT = "The answer does not have the shape of a result.";
const NO_ROWS = `Databricks answered ${MAX_EMPTY_CHUNKS} parts of the result in a row without a row in them, so its reading was given up.`;
const TOO_MANY_CHUNKS = `The result has more than ${many(MAX_CHUNKS)} parts, the most this package reads. Select fewer rows.`;

interface ResultInput {
  readonly send: Send;
  readonly id: string;
  /** The answer that said that the statement succeeded. */
  readonly body: JsonObject;
  readonly page: PageBound;
  /** Whether the statement's one row says how many rows it changed. */
  readonly changesRows: boolean;
  /** Called once, when the result is closed. */
  readonly closed: () => void;
}

interface Chunk {
  readonly rows: readonly (readonly (string | null)[])[];
  readonly next: number | undefined;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function noResult(): DatabricksError {
  return new DatabricksError("connection", NO_RESULT);
}

/** The columns in the order of their values. */
function columnsOf(manifest: JsonObject): readonly JsonObject[] {
  const { columns } = isObject(manifest.schema) ? manifest.schema : {};
  // A statement without rows has none.
  if (columns === undefined || columns === null) return [];
  if (!Array.isArray(columns) || !columns.every(isObject)) throw noResult();
  if (columns.length > MAX_COLUMNS) throw new DatabricksError("byte-budget-refusal", TOO_MANY_COLUMNS);
  const isPlaced = columns.every(({ position }) => typeof position === "number");
  return isPlaced ? columns.toSorted((a, b) => (a.position as number) - (b.position as number)) : columns;
}

/** One chunk, number `index`: its rows, each with one text or null for each of `width` columns, and the next number. */
function chunkOf(value: unknown, index: number, width: number): Chunk {
  const { data_array: rows, next_chunk_index: next } = isObject(value) ? value : {};
  if (rows !== undefined && rows !== null) {
    const isRow = (row: unknown): boolean =>
      Array.isArray(row) && row.length === width && row.every((cell) => cell === null || typeof cell === "string");
    if (!Array.isArray(rows) || !rows.every(isRow)) throw noResult();
  }
  if (next !== undefined && next !== null && (!Number.isSafeInteger(next) || (next as number) <= index)) {
    // A server that names a chunk again would be read without end.
    throw noResult();
  }
  return { rows: (rows ?? []) as Chunk["rows"], next: (next ?? undefined) as number | undefined };
}

/** The count a write answers as the first cell of its one row, where it is one. */
function changedOf(columns: readonly JsonObject[], { rows }: Chunk): number | undefined {
  const [first] = rows;
  if (rows.length !== 1 || columns[0]?.name !== "num_affected_rows") return undefined;
  const count = cellOf(first?.[0] ?? "", "LONG");
  return typeof count === "number" && count >= 0 ? count : undefined;
}

/** The source of a result whose columns and first rows stand in `body`. */
export function readResult({ send, id, body, page, changesRows, closed }: ResultInput): ResultSource {
  const described = columnsOf(isObject(body.manifest) ? body.manifest : {});
  const names = uniqueFieldNames(described.map(({ name }) => textOf(name)));
  const columns = described.map((column, at): Column => {
    const shown = textOf(column.type_text) || textOf(column.type_name);
    return { name: names[at] as string, ...(shown === "" ? {} : { type: shown }) };
  });
  const types = described.map(({ type_name }) => textOf(type_name));
  const first = chunkOf(body.result, 0, columns.length);

  let left = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  let held: Chunk | undefined = first;
  let wanted = 0;
  let [read, empty] = [1, 0];
  const nextChunk = async (): Promise<Chunk> => {
    if (read === MAX_CHUNKS) throw new DatabricksError("byte-budget-refusal", TOO_MANY_CHUNKS);
    read += 1;
    const { body: answered } = await send({ operation: "chunk", parts: [id, String(wanted)] });
    return chunkOf(answered, wanted, columns.length);
  };

  const changed = changesRows ? changedOf(described, first) : undefined;
  return readerSource(
    columns,
    {
      async read() {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- each chunk names the one behind it.
          const { rows, next }: Chunk = held ?? (await nextChunk());
          held = undefined;
          const taken = rows.slice(0, left);
          left -= taken.length;
          const done = next === undefined || left <= 0;
          if (next !== undefined) wanted = next;
          if (taken.length > 0 || done) {
            empty = 0;
            const cells = taken.map((row) =>
              row.map((text, at) => (text === null ? null : cellOf(text, types[at] ?? ""))),
            );
            return { rows: cells, done };
          }
          empty += 1;
          if (empty === MAX_EMPTY_CHUNKS) throw new DatabricksError("connection", NO_ROWS);
        }
      },
      async close() {
        // The statement is over, so nothing is told the server: the next chunk is simply not asked for.
        held = undefined;
        closed();
      },
    },
    changed === undefined ? {} : { rowCount: changed },
  );
}
