/**
 * A read answered part by part, as Studio asks for its rows. A part is asked for only where no row is held, and what a
 * part has beyond the page is kept for the next one (positions.ts), with the reading that goes on from there.
 */
import {
  type BatchLimit,
  type Column,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { Send, Whole } from "./client";
import { TotalReached } from "./errors";
import type { Position, Positions } from "./positions";
import type { Run } from "./runs";

export type Row = readonly unknown[];

/** The next rows of a result, about `count` of them, and how it goes on. */
export type Reading = (send: Send, count: number) => Promise<Part>;

export interface Part {
  readonly rows: readonly Row[];
  /** The reading of the rows behind these, or undefined after the last. */
  readonly next: Reading | undefined;
  /** What the user has to know of these rows. */
  readonly notices?: readonly string[];
  /** Whether the list the rows are of is known to be whole. */
  readonly whole: Whole;
  /** About what the rows and the next reading hold in memory. */
  readonly weight: number;
}

export interface PagedReadInput {
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  /** The editor's text, by which a later page finds this one. */
  readonly text: string;
  readonly page: PageBound;
  readonly columns: readonly string[];
  /** The reading of the first rows, which only the first page of a result does. */
  readonly first: Reading;
}

export interface PagedRead {
  readonly result: ResultSource;
  /** What is known once the first part is read. What a later part brings is told as the result is closed. */
  readonly notices: readonly string[];
}

export async function pagedRead(input: PagedReadInput): Promise<PagedRead> {
  const { send, positions, run, text, page } = input;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const end = offset + wanted;
  /** The part the rows are taken from, undefined before the first one. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  /** The number of the next row to answer. */
  let row = offset;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  let closing = false;
  /** Whether a part failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The part that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  const said = new Set<string>();
  /** Whether the rows end at a bound of the package although more are there. */
  let bounded = false;
  /** Whether every part was of a list known to be whole. A count of any other would be told as that of all rows. */
  let counts = true;

  const unread = (): readonly Row[] => (held === undefined ? [] : held.rows.slice(row - held.from, end - held.from));
  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn() && !bounded;

  /** Asks for parts until a row is held or the read is over: a part may have no row. */
  async function fill(): Promise<void> {
    while (unread().length === 0 && mayAsk()) {
      const asked = (held?.next ?? input.first)(send, end - row);
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
        const { rows, next, notices: more = [], whole, weight } = await asked;
        counts &&= whole === "yes";
        const from = held === undefined ? 0 : held.from + held.rows.length;
        held = { statement: text, from, rows, next, weight };
        for (const notice of more) said.add(notice);
      } catch (error) {
        // The rows before the bound stand; a first part that passes it is a failure.
        if (error instanceof TotalReached && row > offset) {
          bounded = true;
          said.add(`The rows end here. ${error.message}${Number.isFinite(wanted) ? " Load more goes on." : ""}`);
          return;
        }
        failed = !closing;
        throw error;
      }
    }
  }

  await fill();
  const told = [...said];

  async function read(): Promise<RowBatch> {
    await fill();
    const rows = unread();
    row += rows.length;
    return { rows, done: !mayAsk() };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this part is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const whole = !bounded && !goesOn() && unread().length === 0 && row < offset + wanted && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && !whole && !askedAgain) positions.keep(held);
    const later = [...said].filter((notice) => !told.includes(notice));
    return {
      ...(whole && counts && offset === 0 ? { rowCount: answered } : {}),
      ...(bounded ? { boundApplied: true as const } : {}),
      ...(later.length === 0 ? {} : { warnings: later.map((message) => ({ message })) }),
    };
  }

  const columns: readonly Column[] = input.columns.map((name) => ({ name }));
  const source = readerSource(columns, { read, close });
  const result = Object.freeze({
    ...source,
    async next(asked: BatchLimit) {
      const batch = await source.next(asked);
      answered += batch.rows.length;
      return batch;
    },
  });
  return { result, notices: told };
}
