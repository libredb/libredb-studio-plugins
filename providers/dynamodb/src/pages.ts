/**
 * A read answered page by page, as Studio asks for its rows. The API reads a table forward from a key, at most 1 MB of
 * items evaluated for each request, and bills what it evaluated; so a request is sent only for a pull that finds no row
 * held, and what the server answered beyond the page is kept for the next one (positions.ts).
 *
 * The first request of a run asks for as many items as the page still needs, so a small page costs little. A filter may
 * leave fewer of them; the requests after it name no limit, since a limit bounds what is evaluated and not what is
 * answered.
 */
import {
  type BatchLimit,
  type Column,
  type JsonCellText,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { Answer, JsonObject, Send } from "./client";
import { createColumns } from "./columns";
import { createUsage } from "./notices";
import type { Position, Positions } from "./positions";
import { ASKS_CAPACITY, convertible, itemsFrom, itemsOf, itemsOneByOne, lastKeyOf, rowsOf, textsOf } from "./rows";
import type { Run } from "./runs";

export interface PagedRequest {
  readonly operation: "Query" | "Scan" | "ExecuteStatement";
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

/** The most requests one run sends, a loop of one's own over a table read by a filter included. */
export const MAX_REQUESTS = 32;

/** What reads the rest of a table one run does not get through. */
export const WAY_ON: Readonly<Record<PagedRequest["operation"], string>> = Object.freeze({
  Query: "Narrow KeyConditionExpression.",
  Scan: "Read a part of the table with Segment and TotalSegments.",
  ExecuteStatement: "Name the partition key in WHERE.",
});

export async function pagedRead({ send, positions, run, request, page }: PagedReadInput): Promise<ResultSource> {
  const { operation, body, text } = request;
  const partiql = operation === "ExecuteStatement";
  const { limit, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  /** The server's page the rows are taken from, undefined before the first answer. */
  let held: Position | undefined;
  if (offset === 0) positions.drop(text);
  else held = positions.find(text, offset);
  /** The number of the next row to read out of the held items, and of the row the page ends before. */
  let row = offset;
  const end = offset + limit;
  let closing = false;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  const columns = createColumns();
  /** The columns the held items of this page brought, until the first of these rows is answered. */
  let brought: readonly Column[] =
    held === undefined ? [] : columns.add(itemsOneByOne(held.items, row - held.from, end - held.from));
  const usage = createUsage();
  const texts: JsonCellText[] = [];
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;

  /** How many of the held items one read converts next, up to the page's end. */
  const unread = (): number => (held === undefined ? 0 : convertible(held.items, row - held.from, end - held.from));
  const goesOn = (): boolean => held === undefined || held.next !== undefined;
  const mayAsk = (): boolean => row < end && goesOn() && usage.requests() < MAX_REQUESTS;

  /** Holds an answer in the place of the one before it. A function of its own, so that no wait after it keeps the values. */
  function take({ body: answer, bytes }: Answer): void {
    usage.count(answer);
    const token = answer.NextToken;
    const continuation = partiql ? (typeof token === "string" && token !== "" ? token : undefined) : lastKeyOf(answer);
    const from = held === undefined ? 0 : held.from + held.items.length;
    const items = itemsOf(answer);
    held = { statement: text, from, items: textsOf(items), next: continuation, bytes };
    brought = columns.add(items.slice(0, end - from));
  }

  /** Asks for server pages until one holds a row, or none is left to ask for. */
  async function fill(): Promise<void> {
    while (unread() === 0 && mayAsk()) {
      const next = held?.next;
      const bounded = usage.requests() === 0 && limit !== Number.POSITIVE_INFINITY;
      const asked = send({
        operation,
        body: {
          ...body,
          ...ASKS_CAPACITY,
          ...(next === undefined ? {} : { [partiql ? "NextToken" : "ExclusiveStartKey"]: next }),
          ...(bounded ? { Limit: end - row } : {}),
        },
        ...(next === undefined ? {} : { continues: true }),
      })
        .catch((error: unknown) => {
          failed = !closing;
          throw error;
        })
        .then(take);
      out = asked;
      // oxlint-disable-next-line no-await-in-loop -- each request goes on from the key the one before it answered.
      await asked;
    }
  }

  await fill();
  const first = brought;
  brought = [];

  function nextRows(): RowBatch {
    const items = held === undefined ? [] : itemsFrom(held.items, row - held.from, unread());
    const newColumns = brought;
    brought = [];
    const rows = rowsOf(items, columns.names(), row - offset, texts);
    row += rows.length;
    const done = unread() === 0 && !mayAsk();
    return { rows, done, ...(newColumns.length > 0 ? { newColumns } : {}) };
  }

  const read = (): Promise<RowBatch> => fill().then(nextRows);

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const wholeTable = !goesOn() && unread() === 0 && row < end && answered === row - offset;
    // A later page that failed is asked for again from its first row, which the page kept before it leads to.
    const askedAgain = failed && offset > 0;
    if (held !== undefined && !wholeTable && !askedAgain) positions.keep(held);
    const capped = goesOn() && usage.requests() >= MAX_REQUESTS && row < end;
    const messages = [
      usage.notice({ rows: answered, partiql, writes: false }),
      capped
        ? `The run stopped there, before the end: ${MAX_REQUESTS} requests are the most of one run. ${WAY_ON[operation]}`
        : undefined,
    ].filter((message) => message !== undefined);
    return {
      ...(wholeTable && offset === 0 ? { rowCount: answered } : {}),
      ...(messages.length === 0 ? {} : { warnings: messages.map((message) => ({ message })) }),
    };
  }

  const source = readerSource(first, { read, close }, { sparseRows: true, jsonTexts: texts });
  return Object.freeze({
    ...source,
    async next(asked: BatchLimit) {
      const batch = await source.next(asked);
      answered += batch.rows.length;
      return batch;
    },
  });
}
