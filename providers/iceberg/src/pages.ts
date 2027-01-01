/**
 * One page of a result. What a command reads is in memory before its first row is answered, so a page asks for
 * nothing: its rows are made as Studio takes them, and a later page goes on in the same result (held.ts).
 */
import {
  type Column,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
} from "@libredb/provider-sdk/calls";
import { CUT } from "./notices";
import { cutRow } from "./values";

export type Row = readonly unknown[];

/** What one command read. */
export interface Listing {
  readonly columns: readonly string[];
  readonly count: number;
  rowAt(at: number): Row;
  /** What the user has to know of it, told with its first page. */
  readonly notices: readonly string[];
  /** Whether nothing is left out. */
  readonly whole: boolean;
  /** About what it holds in memory. */
  readonly weight: number;
}

/** The most rows made at once, and the most characters after which no further one is. */
const MAX_ROWS = 500;
const MAX_CHARACTERS = 4 * 1_048_576;

/** About how many characters `row` has. */
export const charactersOf = (row: Row): number =>
  row.reduce<number>((sum, cell) => {
    if (typeof cell === "string") return sum + cell.length;
    return typeof cell === "object" && cell !== null ? sum + JSON.stringify(cell).length : sum;
  }, 0);

export interface Page {
  readonly result: ResultSource;
  /** What is known with the first rows. What a later one brings is told as the result is closed. */
  readonly notices: readonly string[];
}

/** The page of `listing`, which calls `letGo` where nothing is behind it. */
export function pageOf(listing: Listing, page: PageBound, letGo: () => void): Page {
  const { limit, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const end = Math.min(listing.count, offset + limit);
  const said = new Set(offset === 0 ? listing.notices : []);
  /** The number of the next row to make, and the rows the host took: it may close before it took every one. */
  let next = offset;
  let taken = 0;
  /** Whether the last of them was larger than what was left of the page, so the host leaves it to the next one. */
  let isLeftOver = false;

  function make(): Row[] {
    const rows: Row[] = [];
    let characters = 0;
    while (next < end && rows.length < MAX_ROWS && characters < MAX_CHARACTERS) {
      const { row, cut } = cutRow(listing.rowAt(next));
      rows.push(row);
      characters += charactersOf(row);
      if (cut) said.add(CUT);
      next += 1;
    }
    return rows;
  }

  let first: Row[] | undefined = make();
  const told = [...said];
  const columns: readonly Column[] = listing.columns.map((name) => ({ name }));
  const source = readerSource(columns, {
    async read(): Promise<RowBatch> {
      const rows = first ?? make();
      first = undefined;
      return { rows, done: next >= end };
    },
    async close() {
      // A page that is full does not say that it is the last one, so the next is asked for.
      const isLast = offset + limit > listing.count && taken >= end - offset && !isLeftOver;
      if (isLast) letGo();
      const later = [...said].filter((notice) => !told.includes(notice));
      return {
        ...(isLast && listing.whole && offset === 0 ? { rowCount: taken } : {}),
        ...(later.length === 0 ? {} : { warnings: later.map((message) => ({ message })) }),
      };
    },
  });
  const result = Object.freeze({
    ...source,
    async next(asked: Parameters<typeof source.next>[0]) {
      const batch = await source.next(asked);
      const [alone] = batch.rows;
      taken += batch.rows.length;
      isLeftOver = batch.rows.length === 1 && alone !== undefined && asked.measure(alone) > asked.maxBytes;
      return batch;
    },
  });
  return { result, notices: told };
}
