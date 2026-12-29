/**
 * The rows of an editor's statement, read part by part as Studio asks for them, and the page of them it asked for.
 *
 * The statement is sent as it was typed, so a later page runs it again and passes over the rows before it by the count
 * in each block. No row is built for one that is passed over.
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
import { ConnectionLostError, connectionError } from "./errors";
import { emptyParts } from "./reads";
import type { HeadColumn, Part, ResultHead } from "./session";
import { shownSentence } from "./shown";
import { NOT_A_NUMBER, type Precision, valueType } from "./values";

/** What is built at once: this many rows, or as many as hold about this many bytes. */
const BATCH_ROWS = 1_000;
const BATCH_BYTES = 1_048_576;
/** About how many bytes a part is asked to have, and the most rows it is asked for. */
const PART_BYTES = 1_048_576;
const MAX_FETCH = 100;
/** The rows the first part of a statement is asked for. The server answers a whole block of its own all the same. */
export const FIRST_FETCH = 1;

const BROKE_OFF = "The connection broke off before the result's end, so the rows shown are not all.";

/** The columns as the editor shows them: a name that comes again gets the first free number behind it. */
export function columnsOf(head: readonly HeadColumn[]): readonly Column[] {
  const taken = new Set(head.map(({ name }) => name));
  const seen = new Map<string, number>();
  return head.map(({ name, type }) => {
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

function bytesOf(cell: unknown): number {
  return typeof cell === "string" || cell instanceof Uint8Array ? cell.length : 8;
}

/**
 * The rows each part is asked for, so that a part stays near 1 MiB: by the widest row there was, and never more than
 * twice as many as the part before.
 */
export function fetchSizes(): (widest: number) => number {
  let [size, seen] = [FIRST_FETCH, 1];
  return (widest) => {
    seen = Math.max(seen, widest);
    size = Math.min(MAX_FETCH, 2 * size, Math.max(1, Math.floor(PART_BYTES / seen)));
    return size;
  };
}

export interface RowsInput {
  readonly head: ResultHead;
  /** Asks for the next part, of `fetchSize` rows at the least. */
  readonly part: (fetchSize: number) => Promise<Part>;
  readonly precision: Precision;
  readonly page: PageBound;
  /** Called once, as nothing more is read: whether the server still holds rows of the result. */
  readonly closed: (unread: boolean) => void;
}

/** The source over a result, once its first row came or it is known to be empty. */
export async function rowsOf({ head, part: ask, precision, page, closed }: RowsInput): Promise<ResultSource> {
  const columns = columnsOf(head.columns);
  const offset = "unlimited" in page ? 0 : page.offset;
  let toPass = offset;
  let left = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  /** The blocks of the last part that are not read, the next one last. */
  let blocks = head.first.blocks.toReversed();
  let { more } = head.first;
  let block: Block | undefined;
  /** The rows of `block` that are not read. */
  let unread = 0;
  let answered = 0;
  let isOpen = true;
  const nextSize = fetchSizes();
  const counted = emptyParts();
  /** The bytes of the widest row, and how many rows there were, of the part that is being read. */
  let [widest, came] = [0, 0];
  /** The places of the columns that held a float which is no number. */
  const noNumbers = new Set<number>();

  const finish = (): void => {
    if (!isOpen) return;
    isOpen = false;
    closed(more);
  };

  const nextPart = async (): Promise<void> => {
    counted(came);
    const part = await ask(nextSize(widest)).catch((error: unknown) => {
      throw error instanceof ConnectionLostError ? connectionError(BROKE_OFF) : error;
    });
    [widest, came] = [0, 0];
    blocks = part.blocks.toReversed();
    ({ more } = part);
  };

  /** Goes on to a block that has a row of the page, or to the end of the result. */
  const goOn = async (): Promise<void> => {
    if (left === 0) return;
    while (unread === 0) {
      const bytes = blocks.pop();
      if (bytes === undefined) {
        block = undefined;
        if (!more) return finish();
        await nextPart();
        continue;
      }
      block = readBlock(bytes, head.columns);
      widest = Math.max(widest, block.widest);
      came += block.rows;
      const passed = Math.min(toPass, block.rows);
      toPass -= passed;
      unread = block.rows - passed;
      if (unread > 0) block.skip(passed);
    }
    // The server has let go of a result whose last part came, so nothing is held for the rows of it.
    if (!more) finish();
  };
  const advance = async (): Promise<void> => {
    try {
      await goOn();
    } catch (error) {
      // Nothing is read behind a failure, whether or not the host closes the source.
      finish();
      throw error;
    }
  };

  const build = (from: Block): unknown[][] => {
    const rows: unknown[][] = [];
    let bytes = 0;
    while (unread > 0 && left > 0 && rows.length < BATCH_ROWS && bytes < BATCH_BYTES) {
      const row = from.next(precision);
      for (const [place, cell] of row.entries()) {
        if (cell === NOT_A_NUMBER) {
          noNumbers.add(place);
          row[place] = null;
        }
        bytes += bytesOf(cell);
      }
      rows.push(row);
      unread -= 1;
      left -= 1;
    }
    answered += rows.length;
    return rows;
  };

  const isWhole = (): boolean => !more && blocks.length === 0 && unread === 0;

  const read = async (): Promise<RowBatch> => {
    await advance();
    const rows = block === undefined ? [] : build(block);
    return { rows, done: left === 0 || isWhole() };
  };

  const close = async (): Promise<SourceEnd> => {
    finish();
    const whole = offset === 0 && isWhole();
    block = undefined;
    blocks = [];
    const unknown = head.columns.flatMap(({ type }, place) =>
      valueType(type) === undefined
        ? [`${columns[place]!.name} is of type ${type}, which this package does not read, so it shows null.`]
        : [],
    );
    const floats = [...noNumbers].map((place) => `${columns[place]!.name} holds NaN or an infinity, shown as null.`);
    const warnings = [...unknown, ...floats].slice(0, 100).map((message) => ({ message: shownSentence(message) }));
    return { ...(whole ? { rowCount: answered } : {}), ...(warnings.length === 0 ? {} : { warnings }) };
  };

  await advance();
  return readerSource(columns, { read, close });
}
