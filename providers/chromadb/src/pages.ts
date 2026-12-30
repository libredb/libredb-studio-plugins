/**
 * A read answered part by part, as Studio asks for its rows. A request is sent only for a pull that finds no row held,
 * and what the server answered beyond the page is kept for the next one (positions.ts). How a read goes on while
 * others delete and add is follow.ts's to say.
 *
 * A part that is larger than one answer may be is asked for again with fewer rows, and the number grows again behind small ones.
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
import type { Send } from "./client";
import { createColumns, ownColumns } from "./columns";
import { ChromadbError, isTooLarge } from "./errors";
import { firstOfMany, firstPoint, type Part, PART_MIB, type Point, readPart } from "./follow";
import type { Position, Positions } from "./positions";
import type { EditorRequest } from "./request";
import { cellsOf, keysLeftOut, type Row } from "./rows";
import type { Run } from "./runs";
import type { Place } from "./writes";

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly request: EditorRequest;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
  readonly page: PageBound;
  /** Asks the server for the collection, which only the first page of a result does. */
  readonly locate: () => Promise<Place>;
}

/**
 * The most rows one request asks for. An answer with fewer records than were asked for is the end, so the number stays
 * within what a hosted Chroma answers to one request, which is 300.
 */
const PART = 250;
/** After an answer of at most this many bytes of weight the next part may have twice its rows: one large record leaves no long run of small parts. */
const GROWS_BELOW = (PART_MIB * 1_048_576) / 2;
const TOO_LARGE =
  "One record here is more than one answer may hold: 32 MiB or 1,000,000 values. Leave embeddings or documents out of include.";

export interface PagedRead {
  readonly result: ResultSource;
  /** What is known once the first part is read. What a later part brings is told as the result is closed. */
  readonly notices: readonly string[];
}

export async function pagedRead(input: PagedReadInput): Promise<PagedRead> {
  const { send, positions, run, request, text, page, locate } = input;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The number of rows the whole result may have, as the text says. */
  const most = request.limit ?? Number.POSITIVE_INFINITY;
  const end = Math.min(offset + wanted, most);
  /** The server's part the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  const place = held?.place ?? (await locate());
  const { include: _include, ...filter } = request.body;
  const reading = { send, place, filter, include: request.include };
  let part = held?.most ?? PART;
  /** The number of the next row to read out of the held ones. */
  let row = offset;
  let closing = false;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  const columns = createColumns(ownColumns(request.include, false));
  const texts: JsonCellText[] = [];
  let leftOut = 0;
  /** Whether the last part had no row that was not read. The next one is asked for whole then, or each may bring none. */
  let bare = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;

  /** The held rows not answered yet, up to the page's end. */
  const unread = (): readonly Row[] => (held === undefined ? [] : held.rows.slice(row - held.from, end - held.from));
  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn();

  /** The next part's place. The first one is looked up only where the read may have a second part. */
  async function pointOf(count: number): Promise<Point> {
    const { offset: first = 0 } = request;
    return held?.next ?? (count < most ? firstOfMany(reading, first) : firstPoint(first));
  }

  async function ask(): Promise<Part> {
    for (;;) {
      const count = bare ? part : Math.min(end - row, part);
      const asked = pointOf(count).then((point) => readPart(reading, point, count));
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after it was too large.
        const answer = await asked;
        if (answer.answerWeight <= GROWS_BELOW) part = Math.max(part, Math.min(PART, 2 * count));
        return answer;
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        if (count === 1) throw new ChromadbError(error.kind, TOO_LARGE);
        part = Math.floor(count / 4) || 1;
      }
    }
  }

  /** Asks for parts until a row is held or the read is over: a part may have no row that was not read. */
  async function fill(): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    while (unread().length === 0 && mayAsk()) await askForPart();
  }

  async function askForPart(): Promise<void> {
    const from = held === undefined ? 0 : held.from + held.rows.length;
    try {
      const { rows, next, leftOut: keys, weight } = await ask();
      leftOut = Math.max(leftOut, keys);
      bare = rows.length === 0;
      const over = from + rows.length >= most;
      held = { statement: text, place, from, rows, next: over ? undefined : next, most: part, weight };
    } catch (error) {
      failed = !closing;
      throw error;
    }
  }

  await fill();
  const own = columns.names().map((name) => ({ name }));
  const first = [...own, ...columns.add(unread())];
  const noted = (): readonly string[] => keysLeftOut(leftOut);
  const told = new Set(noted());

  async function read(): Promise<RowBatch> {
    await fill();
    const rows = unread();
    const newColumns = columns.add(rows);
    const cells = cellsOf(rows, columns.names(), row - offset, texts);
    row += rows.length;
    return { rows: cells, done: !mayAsk(), ...(newColumns.length > 0 ? { newColumns } : {}) };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const whole = !goesOn() && unread().length === 0 && row < offset + wanted && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && !whole && !askedAgain) positions.keep(held);
    const later = noted().filter((notice) => !told.has(notice));
    return {
      ...(whole && offset === 0 ? { rowCount: answered } : {}),
      ...(later.length === 0 ? {} : { warnings: later.map((message) => ({ message })) }),
    };
  }

  const source = readerSource(first, { read, close }, { sparseRows: true, jsonTexts: texts });
  const result = Object.freeze({
    ...source,
    async next(asked: BatchLimit) {
      const batch = await source.next(asked);
      answered += batch.rows.length;
      return batch;
    },
  });
  return { result, notices: [...told] };
}
