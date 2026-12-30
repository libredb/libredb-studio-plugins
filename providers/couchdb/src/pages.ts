/**
 * A read answered part by part, as Studio asks for its rows. A request is sent only for a pull that finds no row held,
 * and what the server answered beyond the page is kept for the next one (positions.ts). How a read goes on is its
 * cursor's to say (cursors.ts).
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
import type { JsonObject } from "./answer";
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { type Cursor, firstCursor } from "./cursors";
import { CouchdbError, isTooLarge } from "./errors";
import { fieldsLeftOut, NESTED, noticesOfRequest, warningsOf } from "./notices";
import type { Position, Positions } from "./positions";
import type { EditorRequest } from "./request";
import { cellsOf } from "./rows";
import type { Run } from "./runs";

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly request: EditorRequest;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
  readonly page: PageBound;
  readonly secretForms: readonly string[];
}

/** The most rows one request asks for. */
const PART = 500;
/**
 * The most MiB of an answer of several rows, for the pages of many people are read at the same time. One row alone may
 * have a whole answer.
 */
const PART_MIB = 4;
/** After an answer of at most this many bytes the next part may have twice its rows: one large document leaves no long run of small parts. */
const GROWS_BELOW = (PART_MIB * 1_048_576) / 2;
const TOO_LARGE_DOCUMENT =
  "One document alone is more than one answer may hold: 32 MiB or 1,000,000 values. Name the fields to read in fields.";
const TOO_LARGE_ROWS =
  "The two or three rows a part needs are more than one answer may hold: 32 MiB or 1,000,000 values. Leave include_docs out, or read the documents one by one with get.";

export interface PagedRead {
  readonly result: ResultSource;
  /** What is known once the first part is read. What a later part brings is told as the result is closed. */
  readonly notices: readonly string[];
}

export async function pagedRead(input: PagedReadInput): Promise<PagedRead> {
  const { send, positions, run, request, text, page, secretForms } = input;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The number of rows the whole result may have, as the text says. */
  const most = request.limit ?? Number.POSITIVE_INFINITY;
  const end = Math.min(offset + wanted, most);
  /** The server's part the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  let part = held?.most ?? PART;
  /** The number of the next row to read out of the held ones. */
  let row = offset;
  let closing = false;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  const columns = createColumns();
  const texts: JsonCellText[] = [];
  const notices = new Set(noticesOfRequest(request));
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;

  /** The held rows not answered yet, up to the page's end. */
  const unread = (): readonly JsonObject[] =>
    held === undefined ? [] : held.rows.slice(row - held.from, end - held.from);
  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn();

  /** The answer to the next part, and the number of rows it was asked for. */
  async function ask(cursor: Cursor): Promise<{ readonly answer: Answer; readonly count: number }> {
    for (;;) {
      const count = Math.min(end - row, part);
      const asked = send({ ...cursor.request(count), ...(count === 1 ? {} : { maxMib: PART_MIB }) });
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after it was too large.
        const answer = await asked;
        if (answer.bytes <= GROWS_BELOW) part = Math.max(part, Math.min(PART, 2 * count));
        return { answer, count };
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        if (count === 1) {
          throw new CouchdbError(error.kind, request.operation === "find" ? TOO_LARGE_DOCUMENT : TOO_LARGE_ROWS);
        }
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
    const cursor = held?.next ?? firstCursor(request);
    const from = held === undefined ? 0 : held.from + held.rows.length;
    try {
      const { answer, count } = await ask(cursor);
      const { rows, next } = cursor.advance(answer, count);
      for (const warning of warningsOf(answer.body, request, secretForms)) notices.add(warning);
      if (answer.cut) notices.add(NESTED);
      const over = from + rows.length >= most;
      held = { statement: text, from, rows, next: over ? undefined : next, most: part, bytes: answer.bytes };
    } catch (error) {
      failed = !closing;
      throw error;
    }
  }

  await fill();
  const first = columns.add(unread());
  const noted = (): readonly string[] => [...notices, ...fieldsLeftOut(columns.leftOut())];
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
