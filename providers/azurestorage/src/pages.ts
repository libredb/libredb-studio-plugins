/**
 * Entities and blobs read page by page, as Studio asks for its rows. The services read forward from a place they
 * answer and never say how many items there are, so a request is sent only for a pull that finds no row held, and what
 * was answered beyond the page is kept for the next one (positions.ts).
 *
 * An answer may be short or empty and still go on: only one that names no further place is the end. So a filter that
 * matches little can take many requests, and a run ends after a number of them or a time, and says so.
 *
 * Items that wait do so as their JSON: as values they take many times as much.
 */
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type Column,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./answer";
import type { Cells } from "./columns";
import { createColumns } from "./columns";
import { AzureError } from "./errors";
import { MAX_REQUESTS, RUN_MS, STOPPED } from "./notices";
import type { Position, Positions } from "./positions";
import type { Run } from "./runs";

/** One answer, as its items and what the next request goes on from. */
export interface Answered {
  readonly items: readonly JsonObject[];
  readonly next: unknown;
  readonly bytes: number;
}

/** What is read page by page. */
export interface PagedRead {
  ask(count: number, next: unknown, withinMs: number): Promise<Answered>;
  cellsOf(item: JsonObject): Cells;
  /** The columns every result has, and the names that stand first among those the rows bring. */
  readonly columns: readonly Column[];
  readonly first: readonly string[];
  /** Whether each request of one result asks for as many items as its first did, which the table service wants. */
  readonly sameCount: boolean;
  /** The row the reader wrote as the last. */
  readonly limit: number | undefined;
  /** What reads the rest where a run ends early. */
  readonly wayOn: string;
  /** What is said of each result, and of a whole one that holds no row. */
  readonly always: readonly string[];
  readonly empty: readonly string[];
  /** Whether what the sign-in may see is a part of what is there, so its end is not the end. */
  readonly partial: boolean;
}

export interface PagedReadInput {
  readonly positions: Positions;
  readonly run: Run;
  /** The editor's text, by which a later page finds this one. */
  readonly statement: string;
  readonly page: PageBound;
  readonly clock?: () => number;
}

/** The most items one request asks for. */
const MOST_OF_A_REQUEST = 1_000;

export async function pagedRead(read: PagedRead, input: PagedReadInput): Promise<ResultSource> {
  const { positions, run, statement, page, clock = () => performance.now() } = input;
  const stopAt = clock() + RUN_MS;
  const whole = "unlimited" in page;
  const { limit, offset } = whole ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The number of the row the page ends before. */
  const end = Math.min(offset + limit, read.limit ?? Number.POSITIVE_INFINITY);
  // A read without pages leaves the place of the tab that shows the text.
  if (offset === 0 && !whole) positions.drop(statement);
  /** The answer the rows are taken from, undefined before the first one. */
  let held: Position | undefined = offset === 0 ? undefined : positions.find(statement, offset);
  /** The number of the next row to read out of the held items. */
  let row = offset;
  const count = read.sameCount && held !== undefined ? held.count : Math.min(end - offset, MOST_OF_A_REQUEST);
  let requests = 0;
  let stopped: keyof typeof STOPPED | undefined;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  /** Whether the last of them was larger than what was left of the page, so the host leaves it to the next one. */
  let leftOver = false;
  let closing = false;
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();

  const columns = createColumns(read.first);
  columns.add([new Map(read.columns.map(({ name, type }) => [name, { value: undefined, type }]))]);

  /** The cells of the items the held answer has for this page, one after the other. */
  function* cellsHeld(): Iterable<Cells> {
    const { items, from } = held as Position;
    for (let at = row - from; at < Math.min(end - from, items.length); at += 1)
      yield read.cellsOf(JSON.parse(items[at]!));
  }
  /** The columns the held items brought, until the first of these rows is answered. */
  let brought: readonly Column[] = held === undefined ? [] : columns.add(cellsHeld());

  /** How many of the held items one read turns into rows: about a batch of them. */
  function unread(): number {
    if (held === undefined) return 0;
    const start = row - held.from;
    const most = Math.min(end - held.from, held.items.length) - start;
    let taken = 0;
    for (let size = 0; taken < most; taken += 1) {
      size += held.items[start + taken]!.length;
      if (taken > 0 && size > BATCH_MAX_BYTES) break;
    }
    return taken;
  }

  const goesOn = (): boolean => held === undefined || held.next !== undefined;

  /** Whether another request is wanted and allowed; what forbids it is remembered. */
  function mayAsk(): boolean {
    if (row >= end || !goesOn() || stopped !== undefined) return false;
    if (requests >= MAX_REQUESTS) stopped = "requests";
    else if (clock() >= stopAt) stopped = "time";
    return stopped === undefined;
  }

  /** Holds an answer in the place of the one before it. A function of its own, so that no wait keeps its values. */
  function take({ items, next, bytes }: Answered): void {
    const from = held === undefined ? 0 : held.from + held.items.length;
    if (next !== undefined && JSON.stringify(next) === JSON.stringify(held?.next)) stopped = "again";
    held = { statement, from, items: items.map((item) => JSON.stringify(item)), next, count, bytes };
    brought = columns.add(cellsHeld());
  }

  /** Asks until an answer holds a row, or none is left to ask for. */
  async function fill(): Promise<void> {
    while (unread() === 0 && mayAsk()) {
      requests += 1;
      const wanted = read.sameCount ? count : Math.min(end - row, MOST_OF_A_REQUEST);
      const asked = read.ask(wanted, held?.next, stopAt - clock()).then(take);
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each request goes on from the place the one before it answered.
        await asked;
      } catch (error) {
        const late = error instanceof AzureError && error.kind === "timeout" && clock() >= stopAt;
        if (!late) {
          failed = !closing;
          throw error;
        }
        stopped = "time";
      }
    }
  }

  function nextRows(): RowBatch {
    const rows: (readonly unknown[])[] = [];
    const taken = unread();
    for (let at = 0; at < taken; at += 1) {
      rows.push(columns.row(read.cellsOf(JSON.parse(held!.items[row - held!.from + at]!))));
    }
    row += taken;
    const newColumns = taken > 0 ? brought : [];
    if (taken > 0) brought = [];
    const done = unread() === 0 && !mayAsk();
    return { rows, done, ...(newColumns.length > 0 ? { newColumns } : {}) };
  }

  await fill();
  const first = [...read.columns, ...brought];
  brought = [];

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const ended = !goesOn() && unread() === 0 && row < end && answered === row - offset && !leftOver;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && !whole && !ended && !askedAgain) positions.keep(held);
    const counted = ended && offset === 0 && !read.partial;
    const messages = [
      ...read.always,
      ...(counted && answered === 0 ? read.empty : []),
      ...(stopped === undefined ? [] : [stopped === "again" ? STOPPED.again : `${STOPPED[stopped]} ${read.wayOn}`]),
    ];
    return {
      ...(counted ? { rowCount: answered } : {}),
      ...(messages.length === 0 ? {} : { warnings: messages.map((message) => ({ message })) }),
    };
  }

  const source = readerSource(first, { read: () => fill().then(nextRows), close }, { sparseRows: true });
  return Object.freeze({
    ...source,
    async next(asked: BatchLimit) {
      const batch = await source.next(asked);
      const [alone] = batch.rows;
      answered += batch.rows.length;
      leftOver = batch.rows.length === 1 && alone !== undefined && asked.measure(alone) > asked.maxBytes;
      return batch;
    },
  });
}
