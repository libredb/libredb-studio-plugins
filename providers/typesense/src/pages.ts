/**
 * A read answered part by part, as Studio asks for its rows. A request is sent only for a pull that finds no row held,
 * and what the server answered beyond the page is kept for the next one (positions.ts). How a read goes on from part to
 * part is its reader's to say (reader.ts).
 *
 * A part that is larger than one answer may be is asked for again with fewer documents, and the number grows again
 * behind small ones.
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
import { isTooLarge, TypesenseError } from "./errors";
import { MOST } from "./follow";
import type { Position, Positions } from "./positions";
import { cellsOf } from "./rows";
import type { Run } from "./runs";

/** One part of a read. */
export interface Part {
  /** The rows that were not read before, which may be none of those the server answered. */
  readonly rows: readonly JsonObject[];
  /** About what they take in memory. */
  readonly weight: number;
}

/** What reads a result from its start to its end. A read that fails leaves it where it was. */
export interface Reader {
  /** Reads on, for about `count` rows. */
  next(count: number): Promise<Part>;
  /** Whether nothing is left to read. */
  readonly ended: boolean;
  /** Whether what it read is all there was, and not what a limit of the server left. */
  readonly whole: boolean;
  /** How many documents match, as the last answer says. */
  readonly found: number;
  /** Whether it may be asked for fewer rows where they are too large. */
  readonly inParts: boolean;
  /** What there is to say once the read is over, each once. */
  atEnd(): readonly string[];
  /** About what it keeps in memory to go on. */
  readonly weight: number;
  /** A reader that goes on from here with another call's `send`, whatever this one does meanwhile. */
  onward(send: Send): Reader;
}

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly run: Run;
  readonly page: PageBound;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
  /** The most rows the text asks for, or undefined for every one. */
  readonly limit: number | undefined;
  /** The parts a later page goes on from. */
  readonly positions: Positions;
  /** The reader of a page that goes on from no other. */
  readonly start: () => Reader;
}

/** A page of a result, and what is known of it once its first rows are read. */
export interface PagedRead {
  readonly source: ResultSource;
  readonly first: readonly JsonObject[];
  readonly found: number;
  /** What there is to say of a read that is over already. */
  readonly notices: readonly string[];
}

/** After an answer of at most this weight the next part may have twice its rows: one large document leaves no long run of small parts. */
const GROWS_BELOW = 2 * 1_048_576;
const TOO_LARGE =
  "The documents here are larger than one answer may hold, 32 MiB or 1,000,000 values. Name the fields to read in include_fields, or leave large ones out with exclude_fields.";

export async function pagedRead(input: PagedReadInput): Promise<PagedRead> {
  const { send, positions, run, text, page } = input;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The number of rows the whole result may have, as the text says. */
  const most = input.limit ?? Number.POSITIVE_INFINITY;
  const end = Math.min(offset + wanted, most);
  /** The part the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  const reader = held?.reader.onward(send) ?? input.start();
  let part = held?.most ?? MOST;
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
  /** Whether the last part had no row that was not read. The next one is asked for whole then, or each may bring none. */
  let bare = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;

  /** The held rows not answered yet, up to the page's end. */
  const unread = (): readonly JsonObject[] =>
    held === undefined ? [] : held.rows.slice(row - held.from, end - held.from);
  /** The number of the first row behind the held ones. */
  const behind = (): number => (held === undefined ? offset : held.from + held.rows.length);
  const goesOn = (): boolean => !reader.ended && behind() < most;
  const mayAsk = (): boolean => row < end && goesOn();

  async function ask(): Promise<Part> {
    for (;;) {
      const count = bare ? part : Math.min(end - row, part);
      const asked = reader.next(count);
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after it was too large.
        const answer = await asked;
        if (answer.weight <= GROWS_BELOW) part = Math.max(part, Math.min(MOST, 2 * count));
        return answer;
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        if (count === 1 || !reader.inParts) throw new TypesenseError(error.kind, TOO_LARGE);
        part = Math.floor(count / 8) || 1;
      }
    }
  }

  /** Asks for parts until a row is held or the read is over: a part may have no row that was not read. */
  async function fill(): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    while (unread().length === 0 && mayAsk()) await askForPart();
  }

  async function askForPart(): Promise<void> {
    const from = behind();
    try {
      const { rows, weight } = await ask();
      bare = rows.length === 0;
      held = { statement: text, from, rows, reader, most: part, weight };
    } catch (error) {
      failed = !closing;
      throw error;
    }
  }

  await fill();
  const firstRows = unread();
  const firstColumns = columns.add(firstRows);
  const notices = reader.atEnd();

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
    const over = !goesOn() && unread().length === 0 && row < offset + wanted && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && (!over || leftOver) && !askedAgain) positions.keep(held);
    const warnings = reader.atEnd().map((message) => ({ message }));
    return {
      ...(over && offset === 0 && (reader.whole || row >= most) ? { rowCount: answered } : {}),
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
    first: firstRows,
    found: reader.found,
    notices,
  };
}
