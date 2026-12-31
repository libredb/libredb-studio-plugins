/**
 * A query answered page by page, as Studio asks for its rows. Every request is one of the org's API calls, so one is
 * sent only for a pull that finds no record held, and what came beyond the page is kept for the next one
 * (positions.ts). Records wait as the text Salesforce sent, and become values as their rows are answered.
 *
 * How many records come at once is a wish: Salesforce sends more or fewer, so what is counted is what came. A result
 * ends where Salesforce says that it does; one that names no way on, or leads back, ends in an error.
 */
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type Column,
  PAGE_MAX_BYTES,
  type PageBound,
  readerSource,
  type ResultSource,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
  type SourceEnd,
  type Warning,
} from "@libredb/provider-sdk/calls";
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { SalesforceError } from "./errors";
import { locatorOf } from "./operations";
import type { Position, Positions } from "./positions";
import { batchOf, isCutShort } from "./records";
import type { Run } from "./runs";
import type { SelectList } from "./select-list";
import { isHigh, type Usage, usageSentence } from "./usage";

export interface PagedReadInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  /** What is sent, and the editor's text, by which a later page finds this one. */
  readonly statement: string;
  readonly text: string;
  readonly list: SelectList;
  readonly page: PageBound;
  /** What the last answer said of the org's calls. */
  readonly usage: () => Usage | undefined;
}

/** The most requests one run sends: 50,000 records of the largest batches. */
const MAX_REQUESTS = 25;
/** What the answers of one run take before no more is asked for. One answer is as large at most. */
const MAX_RUN_BYTES = 32 * 1_048_576;
const [MIN_BATCH, MAX_BATCH] = [200, 2_000];
/** How many answers in a row may hold no record and say that more follow. */
const MAX_EMPTY = 3;
/** What a cell takes in its row whatever it holds, one that its record lacks too. */
const CELL_BYTES = 8;

const NO_WAY_ON =
  "Salesforce answered a part of this result and no way to go on. A query with GROUP BY is not answered in parts: narrow it.";
const LEADS_BACK = "Salesforce named rows that were read already as the next ones, so the result was not read further.";
const ONLY_EMPTY =
  "Salesforce answered no rows several times and says that more follow, so the result was not read further.";
const COUNT_COLUMN: Column = { name: "COUNT()" };

const plural = (count: number, one: string): string =>
  `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`;
const placeIn = (locator: string): number => Number(locator.slice(locator.lastIndexOf("-") + 1));

const cutSentence = (rows: number): readonly string[] =>
  rows === 0
    ? []
    : [`In ${plural(rows, "row")} not all child records are shown. Query the child object itself to read them.`];
const warningsOf = (messages: readonly string[]): readonly Warning[] => messages.map((message) => ({ message }));

/** A result, and what is known of it with its first rows. */
export interface PagedRead {
  readonly source: ResultSource;
  readonly warnings: readonly Warning[];
}

export async function pagedRead(input: PagedReadInput): Promise<PagedRead> {
  const { send, positions, run, statement, text, list, page, usage } = input;
  const { limit, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const batchSize = Math.min(Math.max(limit, MIN_BATCH), MAX_BATCH);
  /** The batch the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  /** The number of the next row, and of the row the page ends before. */
  let row = offset;
  const end = offset + limit;
  let closing = false;
  let [requests, bytes, empty] = [0, 0, 0];
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  /** The numbers of the rows with a child query that was cut short. */
  const cut: number[] = [];
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The number a `COUNT()` answered. */
  let counted: number | undefined;
  const columns = createColumns(list.paths);

  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn() && requests < MAX_REQUESTS && bytes < MAX_RUN_BYTES;
  const recordAt = (at: number): string | undefined =>
    held === undefined || at >= end ? undefined : held.records[at - held.from];

  /** Takes one answer in the place of the batch before it. */
  function take({ text: answer, bytes: size }: Answer): void {
    const { records, done, nextRecordsUrl, totalSize } = batchOf(answer);
    const before = held?.next;
    const next = done ? undefined : nextRecordsUrl;
    if (!done && (next === undefined || next === null)) throw new SalesforceError("query", NO_WAY_ON);
    const locator = done ? undefined : locatorOf(next);
    if (locator !== undefined && before !== undefined && placeIn(locator) <= placeIn(before)) {
      throw new SalesforceError("query", LEADS_BACK);
    }
    empty = records.length === 0 ? empty + 1 : 0;
    if (locator !== undefined && empty > MAX_EMPTY) throw new SalesforceError("query", ONLY_EMPTY);
    if (list.isCount) counted = totalSize;
    bytes += size;
    const from = held === undefined ? 0 : held.from + held.records.length;
    held = { statement: text, from, records, next: locator, bytes: size };
  }

  /** Asks for batches until one holds the next row, or none is left to ask for. */
  async function fill(): Promise<void> {
    while (recordAt(row) === undefined && mayAsk()) {
      const locator = held?.next;
      const asked = send(
        locator === undefined
          ? { operation: "query", statement, batchSize }
          : { operation: "more", locator, batchSize },
      );
      requests += 1;
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each request goes on from the place the one before it answered.
        take(await asked);
      } catch (error) {
        failed = !closing;
        throw error;
      }
    }
  }

  /** The records one read turns into rows, by what their texts and their cells take: at least one, where one is left. */
  function upcoming(): readonly string[] {
    const records: string[] = [];
    let size = 0;
    for (let at = row; records.length < ROW_QUEUE_ROWS; at += 1) {
      const record = recordAt(at);
      if (record === undefined) break;
      size += record.length + columns.names().length * CELL_BYTES;
      if (records.length > 0 && size > ROW_QUEUE_BYTES) break;
      records.push(record);
    }
    return records;
  }

  await fill();
  const usedAtFirst = usage();
  const isHighAtFirst = usedAtFirst !== undefined && isHigh(usedAtFirst);
  const saidOfUsage = isHighAtFirst ? [usageSentence(usedAtFirst)] : [];
  if (counted !== undefined) {
    const rows = [[counted]];
    const source = readerSource([COUNT_COLUMN], {
      read: async () => ({ rows, done: true }),
      async close() {
        run.end();
        return { rowCount: 1 };
      },
    });
    return { source, warnings: warningsOf(saidOfUsage) };
  }
  /** The row behind the first ones, of which it is told at once where a child query was cut short. */
  const told = Math.min(end, held === undefined ? row : held.from + held.records.length);
  const cutAtFirst =
    held === undefined ? 0 : held.records.slice(row - held.from, told - held.from).filter(isCutShort).length;
  for (const record of upcoming()) columns.add(record);
  if (held?.records.length === 0) for (const path of list.paths) columns.addPath(path);
  const first: readonly Column[] = columns.names().map((name) => ({ name }));
  let named = first.length;
  /** Whether the size of the large record that is next was said, so that the next read answers it. */
  let announced = false;

  async function read(): Promise<RowBatch> {
    await fill();
    const rows: (readonly unknown[])[] = [];
    let nextRowBytes: number | undefined;
    for (const record of upcoming()) {
      if (record.length >= BATCH_MAX_BYTES && !announced) {
        // As a cell, a text that stays one takes up to twice its length, for the quotes in it.
        nextRowBytes = Math.min(2 * Buffer.byteLength(record, "utf8"), PAGE_MAX_BYTES);
        break;
      }
      announced = false;
      if (row >= told && isCutShort(record)) cut.push(row);
      rows.push(columns.rowOf(record));
      row += 1;
    }
    announced = nextRowBytes !== undefined;
    const newColumns = columns
      .names()
      .slice(named)
      .map((name) => ({ name }));
    named += newColumns.length;
    return {
      // A row made before a later one brought a column lacks it.
      rows: newColumns.length === 0 ? rows : rows.map((cells) => Object.assign(Array.from({ length: named }), cells)),
      done: recordAt(row) === undefined && !mayAsk(),
      ...(newColumns.length > 0 ? { newColumns } : {}),
      ...(nextRowBytes === undefined ? {} : { nextRowBytes }),
    };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const isWhole = !goesOn() && recordAt(row) === undefined && row < end && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the batch kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && !isWhole && !askedAgain) positions.keep(held);
    const stopped = goesOn() && !mayAsk() && row < end && recordAt(row) === undefined;
    const used = usage();
    const said = [
      ...(stopped
        ? [`The run stopped after ${plural(requests, "API call")}, before the end. Narrow the query, or load more.`]
        : []),
      ...cutSentence(cut.filter((each) => each < offset + answered).length),
      ...(requests > 1 ? [`This result took ${plural(requests, "API call")}.`] : []),
      ...(!isHighAtFirst && used !== undefined && isHigh(used) ? [usageSentence(used)] : []),
    ];
    return {
      ...(isWhole && offset === 0 ? { rowCount: answered } : {}),
      ...(said.length === 0 ? {} : { warnings: warningsOf(said) }),
    };
  }

  const rows = readerSource(first, { read, close, textPlaces: columns.textPlaces }, { sparseRows: true });
  const source = Object.freeze({
    ...rows,
    async next(asked: BatchLimit) {
      const batch = await rows.next(asked);
      answered += batch.rows.length;
      return batch;
    },
  });
  return { source, warnings: warningsOf([...cutSentence(cutAtFirst), ...saidOfUsage]) };
}
