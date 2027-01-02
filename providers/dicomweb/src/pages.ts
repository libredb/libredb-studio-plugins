/**
 * A read answered part by part, as Studio asks for its rows. A request is sent only for a pull that finds no row held,
 * and what the archive answered beyond the page is kept for the next one (positions.ts). How a read goes on from part to
 * part is its reader's to say (reader.ts).
 */
import {
  type BatchLimit,
  type JsonCellText,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import type { Send } from "./client";
import { createColumns } from "./columns";
import type { Position, Positions } from "./positions";
import type { Reader } from "./reader";
import { cellsOf } from "./rows";
import type { Run } from "./runs";

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly run: Run;
  readonly page: PageBound;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
  /** The parts a later page goes on from. */
  readonly positions: Positions;
  /** The reader of a page that goes on from no other. */
  readonly start: () => Reader;
}

/** A page of a result, and what there is to say once its first rows are read. */
export interface PagedRead {
  readonly source: ResultSource;
  readonly notices: readonly string[];
}

export async function pagedRead({ send, positions, run, text, page, start }: PagedReadInput): Promise<PagedRead> {
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const end = offset + wanted;
  /** The part the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  const reader = held?.reader.onward(send) ?? start();
  /** The number of the next row to read out of the held ones. */
  let row = offset;
  let closing = false;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  /** Whether the last of them was larger than what was left of the page, so the host leaves it to the next one. */
  let leftOver = false;
  const columns = createColumns();
  const texts: JsonCellText[] = [];
  const textPlaces = new Set<number>();
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;

  /** The held rows not answered yet, up to the page's end. */
  const unread = (): readonly JsonObject[] =>
    held === undefined ? [] : held.rows.slice(row - held.from, end - held.from);
  const mayAsk = (): boolean => row < end && !reader.ended;

  /** Asks for parts until a row is held or the read is over: a part may have no row that was not read. */
  async function fill(): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    while (unread().length === 0 && mayAsk()) await askForPart();
  }

  async function askForPart(): Promise<void> {
    const from = held === undefined ? offset : held.from + held.rows.length;
    const asked = reader.next(end - row);
    out = asked;
    try {
      const { rows, weight } = await asked;
      held = { statement: text, from, rows, reader, weight };
    } catch (error) {
      failed = !closing;
      throw error;
    }
  }

  await fill();
  const firstColumns = columns.add(unread());
  const notices = reader.said(mayAsk());

  async function read(): Promise<RowBatch> {
    await fill();
    const rows = unread();
    const newColumns = columns.add(rows);
    const cells = cellsOf(rows, {
      names: columns.names(),
      firstRow: row - offset,
      weight: held?.weight ?? 0,
      texts,
      textPlaces,
    });
    row += rows.length;
    return { rows: cells, done: !mayAsk(), ...(newColumns.length > 0 ? { newColumns } : {}) };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const over = reader.ended && unread().length === 0 && row < end && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && (!over || leftOver) && !askedAgain) positions.keep(held);
    const warnings = reader.said().map((message) => ({ message }));
    return {
      ...(over && offset === 0 && reader.whole ? { rowCount: answered } : {}),
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  }

  const source = readerSource(firstColumns, { read, close, textPlaces }, { sparseRows: true, jsonTexts: texts });
  return {
    source: Object.freeze({
      ...source,
      async next(asked: BatchLimit) {
        const batch = await source.next(asked);
        const [alone] = batch.rows;
        answered += batch.rows.length;
        leftOver = batch.rows.length === 1 && alone !== undefined && asked.measure(alone) > asked.maxBytes;
        return batch;
      },
    }),
    notices,
  };
}
