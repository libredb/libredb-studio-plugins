/**
 * A read answered page by page, as Studio asks for its rows. The server walks a result with a cursor, whose sort must
 * end in the collection's unique key; a request is sent only for a pull that finds no row held, and what was answered
 * beyond the page is kept for the next one (positions.ts).
 *
 * The end is the mark that was sent, answered again. A search the server stopped early answers that mark as well, so
 * `partialResults` is read first: what it found is shown, and never taken for the whole.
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
import { notSolr, SolrError } from "./errors";
import { keyNotNamed, PARTIAL } from "./notices";
import type { Position, Positions } from "./positions";
import { type Found, foundIn, lacksKey, rowsOf, uniqueKeyOf } from "./rows";
import type { Run } from "./runs";

export interface PagedRequest {
  readonly collection: string;
  readonly body: JsonObject;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
}

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly request: PagedRequest;
  readonly page: PageBound;
}

/** The most documents one request asks for. */
const PART = 500;
const START = "*";
const NO_KEY =
  'This collection cannot be read page by page, because its unique key could not be read. Write a limit, such as "limit": 100.';

async function keyOf(send: Send, collection: string): Promise<string> {
  const key = await uniqueKeyOf(send, collection);
  if (key === undefined) throw new SolrError("query", NO_KEY);
  return key;
}

export async function pagedRead({ send, positions, run, request, page }: PagedReadInput): Promise<ResultSource> {
  const { collection, body, text } = request;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The server's part the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  const key = held?.key ?? (await keyOf(send, collection));
  const sort = `${(body.sort as string | undefined) ?? "score desc"},${key} asc`;
  /** The number of the next row to read out of the held documents, and of the row the page ends before. */
  let row = offset;
  const end = offset + wanted;
  let closing = false;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  const columns = createColumns();
  const texts: JsonCellText[] = [];
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  let partial = false;
  let keyMissing = false;

  /** The held documents not answered yet, up to the page's end. */
  const unread = (): Found => ({
    docs: held === undefined ? [] : held.docs.slice(row - held.from, end - held.from),
    highlighting: held?.highlighting,
  });
  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn();

  /** Asks for the next part where no document is held. */
  async function fill(): Promise<void> {
    if (unread().docs.length > 0 || !mayAsk()) return;
    const from = held === undefined ? 0 : held.from + held.docs.length;
    const cursorMark = held?.next ?? START;
    const limit = Math.min(end - row, PART);
    const asked = send({
      route: "select",
      name: collection,
      body: JSON.stringify({
        ...body,
        sort,
        limit,
        params: { ...(body.params as JsonObject | undefined), cursorMark },
      }),
    });
    out = asked;
    const answer = await asked.catch((error: unknown) => {
      failed = !closing;
      throw error;
    });
    const found = foundIn(answer, limit);
    const { nextCursorMark: next } = answer.body;
    partial = answer.partial;
    // Without a document the mark cannot have moved, and one that did would be asked for without end.
    const moved = next !== cursorMark;
    if (!partial && (typeof next !== "string" || (moved && found.docs.length === 0))) throw notSolr();
    const goesFurther = !partial && moved;
    held = {
      ...found,
      statement: text,
      key,
      from,
      next: goesFurther ? (next as string) : undefined,
      bytes: answer.bytes,
    };
  }

  await fill();
  const first = unread();
  const firstColumns = columns.add(first.docs, first.highlighting !== undefined);

  async function read(): Promise<RowBatch> {
    await fill();
    const found = unread();
    const newColumns = columns.add(found.docs, found.highlighting !== undefined);
    const rows = rowsOf(found, { shown: columns.shown(), key, firstRow: row - offset, texts });
    keyMissing ||= lacksKey(found, key);
    row += rows.length;
    return { rows, done: !mayAsk(), ...(newColumns.length > 0 ? { newColumns } : {}) };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const whole = !partial && !goesOn() && unread().docs.length === 0 && row < end && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (partial) positions.drop(text);
    else if (held !== undefined && !whole && !askedAgain) positions.keep(held);
    const messages = [partial ? PARTIAL : undefined, keyMissing ? keyNotNamed(key) : undefined].filter(
      (message) => message !== undefined,
    );
    return {
      ...(whole && offset === 0 ? { rowCount: answered } : {}),
      ...(messages.length === 0 ? {} : { warnings: messages.map((message) => ({ message })) }),
    };
  }

  const source = readerSource(firstColumns, { read, close }, { sparseRows: true, jsonTexts: texts });
  return Object.freeze({
    ...source,
    async next(asked: BatchLimit) {
      const batch = await source.next(asked);
      answered += batch.rows.length;
      return batch;
    },
  });
}
