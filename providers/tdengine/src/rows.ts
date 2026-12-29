/**
 * The rows of an editor's statement, read block by block as Studio asks for them, and the page of them it asked for.
 *
 * The statement is sent as it was typed, so a later page runs it again and passes over the rows before it by the count
 * in each block's head. No row is built for one that is passed over.
 */
import {
  type Column,
  type PageBound,
  type ResultSource,
  type RowBatch,
  readerSource,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { type Block, readBlock } from "./block";
import { ConnectionLostError, connectionError, unreadable } from "./errors";
import { MAX_EMPTY_BLOCKS } from "./reads";
import type { HeadColumn, ResultHead, Session } from "./session";
import { shownSentence } from "./shown";
import { NOT_A_NUMBER, typeWord } from "./values";

/** What is built at once: this many rows, or as many as hold about this many bytes. */
const BATCH_ROWS = 1_000;
const BATCH_BYTES = 1_048_576;

const BROKE_OFF = "The connection broke off before the result's end, so the rows shown are not all.";
const NEVER_ENDS = "The server answers one part after another without a row, so the reading was ended.";

/** The columns as the editor shows them: a name that comes again gets the first free number behind it. */
export function columnsOf(head: readonly HeadColumn[]): readonly Column[] {
  const taken = new Set(head.map(({ name }) => name));
  const seen = new Map<string, number>();
  return head.map((column) => {
    const { name } = column;
    const type = typeWord(column);
    const typed = type === undefined ? {} : { type };
    let count = (seen.get(name) ?? 0) + 1;
    if (count === 1) {
      seen.set(name, count);
      return { name, ...typed };
    }
    while (taken.has(`${name} (${count})`)) count += 1;
    seen.set(name, count);
    taken.add(`${name} (${count})`);
    return { name: `${name} (${count})`, ...typed };
  });
}

function bytesOf(cell: unknown): number {
  return typeof cell === "string" || cell instanceof Uint8Array ? cell.length : 8;
}

export interface RowsInput {
  readonly session: Pick<Session, "block">;
  readonly head: ResultHead;
  readonly page: PageBound;
  /** Called once, as the rows are closed. */
  readonly closed: () => void;
}

/** The source over a result, once its first block came or it is known to be empty. */
export async function rowsOf({ session, head, page, closed }: RowsInput): Promise<ResultSource> {
  const columns = columnsOf(head.columns);
  const offset = "unlimited" in page ? 0 : page.offset;
  let toPass = offset;
  let left = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  let block: Block | undefined;
  let at = 0;
  let answered = 0;
  let ended = false;
  /** The places of the columns that held a float which is no number. */
  const noNumbers = new Set<number>();

  /** Goes on to a block that has a row of the page, or to the end of the result. */
  const advance = async (): Promise<void> => {
    if (left === 0) return;
    let empty = 0;
    while (!ended && (block === undefined || at === block.rows)) {
      const bytes = await session.block(head).catch((error: unknown) => {
        throw error instanceof ConnectionLostError ? connectionError(BROKE_OFF) : error;
      });
      block = bytes === undefined ? undefined : readBlock(bytes, head.columns);
      ended = block === undefined;
      const rows = block?.rows ?? 0;
      empty = rows === 0 ? empty + 1 : 0;
      if (empty === MAX_EMPTY_BLOCKS) throw connectionError(NEVER_ENDS);
      at = Math.min(toPass, rows);
      toPass -= at;
    }
  };

  const build = (from: Block): unknown[][] => {
    const rows: unknown[][] = [];
    let bytes = 0;
    while (at < from.rows && left > 0 && rows.length < BATCH_ROWS && bytes < BATCH_BYTES) {
      const row = from.row(at);
      for (const [place, cell] of row.entries()) {
        if (cell === NOT_A_NUMBER) {
          noNumbers.add(place);
          row[place] = null;
        }
        bytes += bytesOf(cell);
      }
      rows.push(row);
      at += 1;
      left -= 1;
    }
    answered += rows.length;
    return rows;
  };

  const read = async (): Promise<RowBatch> => {
    await advance();
    const rows = block === undefined || ended ? [] : build(block);
    return { rows, done: ended || left === 0 };
  };

  const close = async (): Promise<SourceEnd> => {
    block = undefined;
    closed();
    const unknown = head.columns.flatMap((column, place) =>
      typeWord(column) === undefined
        ? [`${columns[place]!.name} is of type ${column.type}, which this package does not know, so it shows null.`]
        : [],
    );
    const floats = [...noNumbers].map((place) => `${columns[place]!.name} holds NaN or an infinity, shown as null.`);
    const warnings = [...unknown, ...floats].slice(0, 100).map((message) => ({ message: shownSentence(message) }));
    return {
      ...(ended && offset === 0 ? { rowCount: answered } : {}),
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  };

  if (head.columns.length === 0) throw unreadable();
  await advance();
  return readerSource(columns, { read, close });
}
