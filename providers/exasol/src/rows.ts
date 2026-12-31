/**
 * The rows of an editor's statement, read part by part as Studio asks for them, and the page of them it asked for.
 *
 * The first rows may come with the answer to the statement, all of them, some or none; the others are asked for by
 * their place in the result. The statement is sent as it was typed, so a later page runs it again.
 */
import {
  BATCH_MAX_BYTES,
  type Column,
  type PageBound,
  type ResultSource,
  type RowBatch,
  readerSource,
} from "@libredb/provider-sdk/calls";
import type { HeadColumn, ResultHead } from "./answers";
import type { Cells } from "./cells";
import { ConnectionLostError, connectionError } from "./errors";
import type { Session } from "./session";
import { shownSentence } from "./shown";
import { noticeOf, readersOf, typeWord } from "./values";

/** The most rows built at once; the most bytes are those of a batch. */
const BATCH_ROWS = 1_000;
const MAX_NOTICES = 100;

const BROKE_OFF = "The connection ended before the result's end, so the rows shown are not all.";

/** The columns as the editor shows them: a name that comes again gets the first free number behind it. */
export function columnsOf(head: readonly HeadColumn[]): readonly Column[] {
  const taken = new Set(head.map(({ name }) => name));
  const seen = new Map<string, number>();
  return head.map((column) => {
    const { name } = column;
    const type = typeWord(column);
    let count = (seen.get(name) ?? 0) + 1;
    if (count === 1) {
      seen.set(name, count);
      return { name, type };
    }
    while (taken.has(`${name} (${count})`)) count += 1;
    seen.set(name, count);
    taken.add(`${name} (${count})`);
    return { name: `${name} (${count})`, type };
  });
}

export interface RowsInput {
  readonly session: Pick<Session, "rowsFrom" | "formats">;
  readonly head: ResultHead;
  readonly page: PageBound;
  /** Why the rows are no longer to be read, or undefined where nobody stopped the read. */
  readonly stopped: () => Error | undefined;
  /** Called once, as the rows are closed. */
  readonly closed: () => void;
}

/** What a user should know of the columns before the first row. */
export function noticesOf({ session, head }: Pick<RowsInput, "session" | "head">): readonly { message: string }[] {
  const names = columnsOf(head.columns);
  return head.columns
    .flatMap((column, at) => noticeOf(column, names[at]!.name, session.formats) ?? [])
    .slice(0, MAX_NOTICES)
    .map((message) => ({ message: shownSentence(message) }));
}

/** The source over the page of a result. */
export function rowsOf({ session, head, page, stopped, closed }: RowsInput): ResultSource {
  const { rows } = head;
  const [offset, wanted] = "unlimited" in page ? [0, rows] : [page.offset, page.offset + page.limit];
  const end = Math.min(rows, wanted);
  const readers = readersOf(head.columns, session.formats);
  let cells: Cells = head.cells;
  /** The place of the next row in the result. */
  let place = Math.min(offset, end);
  let isAnnounced = false;
  if (cells.left > 0) cells.pass(Math.min(place, cells.left));

  const read = async (): Promise<RowBatch> => {
    if (place < end && cells.left === 0) {
      cells = await session.rowsFrom(head, place).catch((error: unknown) => {
        throw error instanceof ConnectionLostError ? connectionError(BROKE_OFF) : error;
      });
    }
    const built: unknown[][] = [];
    let bytes = 0;
    while (place < end && cells.left > 0 && built.length < BATCH_ROWS) {
      const size = cells.size();
      if (size >= BATCH_MAX_BYTES && !isAnnounced) {
        isAnnounced = true;
        return { rows: built, done: false, nextRowBytes: size };
      }
      if (built.length > 0 && bytes + size > BATCH_MAX_BYTES) break;
      bytes += size;
      built.push(cells.take(readers));
      isAnnounced = false;
      place += 1;
    }
    return { rows: built, done: place >= end };
  };

  const source = readerSource(
    columnsOf(head.columns),
    { read, close: async () => closed() },
    // A result that was cut at the page's end does not say how many rows there are.
    rows < wanted || "unlimited" in page ? { rowCount: rows } : {},
  );
  return {
    ...source,
    // Asked before each batch, since the source holds rows that have come and would hand them on after a stop.
    async next(limit) {
      const reason = stopped();
      if (reason !== undefined) throw reason;
      return source.next(limit);
    },
  };
}
