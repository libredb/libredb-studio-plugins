/**
 * A search answered page by page, as Studio asks for its rows. The server is asked for the next page only where no
 * entry is held, and what a page of it has beyond Studio's page is kept for the next one (positions.ts), with the
 * connection it came on.
 *
 * What ended the answer is said with the last of its rows and not before: until then the result goes on.
 */
import {
  type BatchLimit,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import type { Reader } from "./client";
import { LdapError, notLdap } from "./errors";
import type { Entry } from "./messages";
import { alsoElsewhere, atMostSentence, cutSentence, elsewhereSentence, NOWHERE_ELSE, ROWS_BOUND } from "./notices";
import type { Part, Positions } from "./positions";
import type { Search } from "./requests";
import { createColumns } from "./rows";
import type { Run } from "./runs";
import { ask } from "./search";

export interface PagedReadInput {
  readonly reader: Reader;
  readonly positions: Positions;
  readonly run: Run;
  /** The editor's text, by which a later page finds this one. */
  readonly statement: string;
  readonly page: PageBound;
  readonly search: Search;
  /**
   * The entries one request asks for, undefined for all at once. That is how a server's own entries are asked for: they
   * are few, and stand outside of the databases that answer page by page.
   */
  readonly size: number | undefined;
  /** The most entries the command asks for. */
  readonly most: number | undefined;
  /** What is said of an answer without an entry. */
  readonly whyEmpty: () => Promise<readonly string[]>;
}

/** The rows that are made at once: the columns they bring are then those of rows that are shown soon. */
const ROWS_AT_ONCE = 100;
const START = Buffer.alloc(0);

/** What the server gives behind `held`, or from the start. Pages without an entry are followed by the next one. */
async function partBehind(
  { reader, search, size, most = Number.POSITIVE_INFINITY }: PagedReadInput,
  held: Part | undefined,
): Promise<Part> {
  const from = held === undefined ? 0 : held.from + held.entries.length;
  const left = most - from;
  let elsewhere = held?.elsewhere ?? NOWHERE_ELSE;
  let cookie = held?.rest?.cookie ?? START;
  let kept = held?.rest?.connection;
  try {
    for (let empty = 0; ; empty += 1) {
      const page = size === undefined ? undefined : { size: Math.min(size, left), cookie };
      // oxlint-disable-next-line no-await-in-loop -- each page is asked for with what the one before it ended with.
      const { connection, value: found } = await (kept === undefined
        ? reader.take((taken) => ask(reader, taken, search, page))
        : ask(reader, kept, search, page).then((value) => ({ connection: kept as NonNullable<typeof kept>, value })));
      kept = connection;
      elsewhere = alsoElsewhere(elsewhere, found.references, reader.options);
      if (found.entries.length === 0 && found.cookie !== undefined) {
        if (found.cookie.equals(cookie) || empty === BOUNDS.emptyPages) {
          throw notLdap();
        }
        cookie = found.cookie;
        continue;
      }
      const isFull = found.entries.length >= left;
      // The server's own count of what the command asks for is the command's end and no other.
      const isOver = found.entries.length > left || (found.cut !== undefined && "result" in found.cut);
      // A search of the base alone has one entry, whatever place to go on from the server names behind it.
      const mayGoOn = found.cookie !== undefined && search.scope !== "base";
      const atMost = isFull && isOver ? "has" : isFull && mayGoOn ? "may" : undefined;
      const rest = isFull || found.cookie === undefined ? undefined : { connection, cookie: found.cookie };
      // A connection on which an answer stands open is not used for another.
      if (rest === undefined && found.cookie !== undefined) connection.close();
      else if (rest === undefined) reader.giveBack(connection);
      const entries = found.entries.length > left ? found.entries.slice(0, left) : found.entries;
      const cut = atMost === undefined ? found.cut : undefined;
      return { from, entries, rest, cut, atMost, elsewhere, weight: found.weight };
    }
  } catch (error) {
    kept?.destroy();
    throw error;
  }
}

export async function pagedRead(input: PagedReadInput): Promise<ResultSource> {
  const { reader, positions, run, statement, page, search, most } = input;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: BOUNDS.callRows, offset: 0 } : page;
  const end = offset + wanted;
  /** The part the rows are taken from, undefined before the first one. */
  let held: Part | undefined;
  if (offset === 0) positions.drop(statement);
  else held = positions.claim(statement, offset);
  /** The number of the next row to answer. */
  let row = offset;
  /** The rows the host was answered. It may close before it was answered every row that was read. */
  let answered = 0;
  /** Whether the last of them was larger than what was left of the page, so the host leaves it to the next one. */
  let leftOver = false;
  let failed = false;
  /** The part that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  let notes: readonly string[] = [];
  const columns = createColumns(search.attributes);

  const unread = (): readonly Entry[] =>
    held === undefined ? [] : held.entries.slice(row - held.from, end - held.from);
  const isWanting = (): boolean => row < end && unread().length === 0 && goesOn();
  const goesOn = (): boolean => held === undefined || held.rest !== undefined;

  /** Asks for parts until an entry is held or the answer is over. */
  async function fill(): Promise<void> {
    while (isWanting()) {
      const asked = partBehind(input, held);
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
        held = await asked;
        // An answer that was cut is short for the reason it was cut for, and no other is looked for.
        const isEmpty = held.from + held.entries.length === 0 && held.cut === undefined && !goesOn();
        // oxlint-disable-next-line no-await-in-loop -- asked for once, where the answer is over.
        if (isEmpty) notes = await input.whyEmpty();
      } catch (error) {
        // The entries before the bound of a call stand; the rest of the answer cannot be had.
        if (held !== undefined && row > offset && error instanceof LdapError && error.kind === "byte-budget-refusal") {
          held = { ...held, rest: undefined, cut: { bound: error } };
          return;
        }
        failed = true;
        held?.rest?.connection.destroy();
        throw error;
      }
    }
  }

  await fill();

  async function read(): Promise<RowBatch> {
    await fill();
    const entries = unread().slice(0, ROWS_AT_ONCE);
    row += entries.length;
    const newColumns = columns.add(entries);
    return {
      rows: entries.map(columns.cells),
      done: row >= end || (unread().length === 0 && !goesOn()),
      ...(newColumns.length === 0 ? {} : { newColumns }),
    };
  }

  function endOf(part: Part): SourceEnd {
    const { from, entries, cut, atMost, elsewhere } = part;
    const isBounded = cut !== undefined && "bound" in cut;
    return {
      ...(cut === undefined ? { rowCount: from + entries.length } : {}),
      ...(isBounded ? { boundApplied: true as const } : {}),
      warnings: [
        ...notes,
        ...(atMost === undefined || most === undefined ? [] : [atMostSentence(most, atMost)]),
        ...(cut === undefined ? [] : [cutSentence(cut, reader.options)]),
        ...(elsewhere.count === 0 ? [] : [elsewhereSentence(elsewhere)]),
      ].map((message) => ({ message })),
    };
  }

  async function close(): Promise<SourceEnd> {
    run.stop();
    // The pull that waits for this part is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    if (held === undefined || failed) return {};
    const said = columns.notices().map((message) => ({ message }));
    const taken = offset + answered - (leftOver ? 1 : 0);
    const isLast = held.rest === undefined && taken === held.from + held.entries.length;
    if (isLast && (row < end || "unlimited" in page)) {
      const { warnings = [], ...rest } = endOf(held);
      return { ...rest, warnings: [...said, ...warnings] };
    }
    if ("unlimited" in page) {
      held.rest?.connection.close();
      // Where the host stopped before that, it says so itself.
      return row < end ? { warnings: said } : { boundApplied: true, warnings: [...said, { message: ROWS_BOUND }] };
    }
    positions.keep({ ...held, statement });
    // The count is of the whole answer, whether or not this page shows it.
    const { rowCount } = held.rest === undefined ? endOf(held) : {};
    return { ...(rowCount === undefined ? {} : { rowCount }), warnings: said };
  }

  const source = readerSource(columns.fixed, { read, close }, { sparseRows: true });
  return Object.freeze({
    ...source,
    async next(limit: BatchLimit) {
      const batch = await source.next(limit);
      const [alone] = batch.rows;
      answered += batch.rows.length;
      leftOver = batch.rows.length === 1 && alone !== undefined && limit.measure(alone) > limit.maxBytes;
      return batch;
    },
  });
}
