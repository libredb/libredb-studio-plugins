/**
 * Messages read page by page, as Studio asks for them. Each request asks for one message more than it needs and reads
 * how many match in all: whether more follow is known from that and never guessed.
 *
 * A request goes on at the millisecond where the one before it stopped (cursor.ts), over the range that was fixed when
 * the statement was run. It is sent only for a pull that finds no row held.
 *
 * Graylog holds each answer in its memory for five minutes, so a request is small on purpose, and no message is asked
 * for twice without need.
 */
import {
  type BatchLimit,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  type SourceEnd,
  type Warning,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject, objectsOf } from "./answer";
import type { Send } from "./client";
import { createColumns, TIME_FIELD } from "./columns";
import { advanced, behindEdge, type Cursor, edgeOf, type MessageRow } from "./cursor";
import { GraylogError, isTooLarge, notGraylog } from "./errors";
import { aboutRange, createNotices, crowded, cutByLimit, newestRun, STORAGE_RED, wholeReadCut } from "./notices";
import type { Mark, Positions, Range } from "./positions";
import type { RequestOf } from "./request";
import type { Run } from "./runs";
import { countOf, findMessages } from "./search";
import { storageWord } from "./storage";
import { readStamp } from "./times";

export interface MessagesInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly request: RequestOf<"messages">;
  /** The editor's whole text, which a later page is asked for with. */
  readonly statement: string;
  readonly page: PageBound;
}

export interface Read {
  readonly source: ResultSource;
  readonly pageApplied: boolean;
  /** What is known to say before a row is taken. */
  readonly warnings?: readonly Warning[];
}

/** The messages of the first request, before the size of one is known. */
const FIRST_PART = 100;
const MOST_IN_PART = 500;
/** The bytes a request aims at. */
const AIM_BYTES = 2 * 1_048_576;
/** What a part that was too large is divided by. */
const PART_CUT = 10;
/** The most messages a search reaches from where its window begins, those it passes over and those it answers. */
const MOST_REACHED = 10_000;
/** What a read without a page ends at. */
const WHOLE_READ_MESSAGES = 10_000;
const WHOLE_READ_BYTES = 32 * 1_048_576;

const STILL_TOO_LARGE =
  "The messages here are larger than one request may take, 32 MiB, even one at a time. Narrow the query to leave them out.";

/** One message of an answer, inside `window`. */
function rowOf({ index, message }: JsonObject, { start, end }: Range): MessageRow {
  if (typeof index !== "string" || !isObject(message)) throw notGraylog();
  const fields = new Map(Object.entries(message));
  const ms = readStamp(fields.get(TIME_FIELD));
  const id = fields.get("_id");
  if (ms === undefined || ms < start || ms >= end || typeof id !== "string") throw notGraylog();
  return { ms, key: `${index}/${id}`, fields };
}

/** What one part of a read brought. */
interface Part {
  readonly fresh: readonly MessageRow[];
  /** Whether more messages stand behind these. */
  readonly more: boolean;
}

export async function readMessages(input: MessagesInput): Promise<Read> {
  const { send, positions, run, request, statement, page } = input;
  const { direction } = request;
  const newestFirst = direction === "backward";
  const whole = "unlimited" in page;
  const { limit: wanted, offset } = whole ? { limit: WHOLE_READ_MESSAGES, offset: 0 } : page;
  const written = request.limit ?? Number.POSITIVE_INFINITY;
  /** The number of the row the page ends before. */
  const end = Math.min(offset + wanted, written);
  const range = { start: request.start, end: request.end };
  const from =
    offset === 0
      ? {
          mark: { cursor: { ...range, seen: [] }, ended: false },
          part: FIRST_PART,
          range,
          // A read without pages leaves the place of the tab that shows the text.
          replaced: !whole && positions.drop(statement, range),
          cutSaidAt: undefined,
        }
      : positions.find(statement, offset);

  let { cursor, ended } = from.mark as Pick<Mark, "cursor" | "ended">;
  let { part, cutSaidAt } = from;
  /** The most messages of a part, lowered for the rest of the page by one that was too large. */
  let fits = MOST_IN_PART;
  /** The message that is asked for beside those of a part; none once it alone made an answer too large. */
  let spare = 1;
  /** The number of the next row to read. */
  let row = offset;
  let bytes = 0;
  /** Whether a whole read stopped at its own bound. */
  let bounded = false;
  /** The last rows that were read, the number of the first of them, and the cursor they were read from. */
  let last: { readonly row: number; readonly cursor: Cursor; readonly rows: readonly MessageRow[] } | undefined;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  /** Whether the last of them was larger than what was left of the page, so the host leaves it to the next one. */
  let leftOver = false;
  let closing = false;
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  const columns = createColumns();
  const notices = createNotices();
  if (offset > 0 && from.replaced) notices.add(newestRun(from.range.start, from.range.end));

  /** The messages of `window` behind the first `skipped`, at most `limit`, and how many it has in all. */
  async function find(skipped: number, limit: number, window: Range = cursor) {
    const scope = { ...request, start: window.start, end: window.end };
    const sent = findMessages(send, scope, { offset: skipped, limit, newestFirst });
    out = sent;
    const { result, bytes: size } = await sent;
    const rows = objectsOf(result.messages).map((each) => rowOf(each, window));
    const total = countOf(result.total_results);
    const ordered = rows.every(({ ms }, at) => {
      const before = rows[at - 1]?.ms ?? ms;
      return newestFirst ? ms <= before : ms >= before;
    });
    const some = rows.length > 0 || skipped >= total;
    if (!ordered || !some || rows.length > limit || total < rows.length) throw notGraylog();
    bytes += size;
    if (rows.length > 0) part = Math.max(1, Math.floor((AIM_BYTES * rows.length) / size));
    return { rows, total, more: skipped + rows.length < total };
  }

  /**
   * The messages behind the cursor, by reading its window from its beginning and taking out what was read before. It
   * goes in parts too, each from the last message of the one before it on, so what stands at one millisecond makes no
   * answer larger than another.
   */
  async function askAgain(need: number): Promise<Part> {
    const seen = new Set(cursor.seen);
    const fresh: MessageRow[] = [];
    for (let skipped = 0; skipped < MOST_REACHED;) {
      const limit = Math.min(Math.min(cursor.seen.length + need, part, fits) + spare, MOST_REACHED - skipped);
      // oxlint-disable-next-line no-await-in-loop -- each part begins where the one before it ended.
      const { rows, more } = await find(skipped, limit);
      for (const each of rows) if (!seen.has(each.key)) fresh.push(each);
      for (const { key } of rows) seen.add(key);
      if (fresh.length > need || !more) return { fresh, more };
      skipped += Math.max(1, rows.length - 1);
    }
    return { fresh, more: true };
  }

  /** The rows behind the cursor: `need` and one more, or fewer. */
  async function ask(need: number): Promise<Part> {
    const read = cursor.seen.length;
    if (read === 0) return find(0, need + spare).then(({ rows, more }) => ({ fresh: rows, more }));
    const limit = Math.min(1 + need + spare, MOST_REACHED - read + 1);
    const { rows, more } = await find(read - 1, limit);
    const seen = new Set(cursor.seen);
    const fresh = rows.slice(1).filter(({ key }) => !seen.has(key));
    // Where another message stands in that place, or only read ones behind it, some arrived or went since.
    if (rows[0]?.key !== cursor.seen.at(-1) || (fresh.length === 0 && rows.length > 1)) return askAgain(need);
    return { fresh, more };
  }

  /** `ask` in parts small enough to be answered. */
  async function askWhatFits(need: number): Promise<Part> {
    for (;;) {
      const asked = Math.min(need, fits);
      try {
        // oxlint-disable-next-line no-await-in-loop -- asked again only where an answer was too large.
        return await ask(asked);
      } catch (error) {
        const tooLarge = isTooLarge(error);
        if (tooLarge && asked > 1) fits = Math.max(1, Math.floor(asked / PART_CUT));
        else if (tooLarge && spare > 0) spare = 0;
        else throw tooLarge ? new GraylogError("byte-budget-refusal", STILL_TOO_LARGE) : error;
      }
    }
  }

  /** Whether more messages stand at the cursor's millisecond than were read there. */
  async function isCrowded(): Promise<boolean> {
    const edge = edgeOf(cursor, direction);
    const { total } = await find(0, 1, { start: edge, end: edge + 1 });
    return total > cursor.seen.length;
  }

  /** The next rows of the page, none only at its end. */
  async function nextRows(): Promise<readonly MessageRow[]> {
    while (row < end && !ended && !bounded) {
      const need = Math.min(end - row, part);
      // oxlint-disable-next-line no-await-in-loop -- each part begins where the one before it ended.
      const { fresh, more } = await askWhatFits(need);
      if (fresh.length === 0 && more) {
        // oxlint-disable-next-line no-await-in-loop -- the read goes on behind this millisecond.
        if (await isCrowded()) notices.add(crowded(edgeOf(cursor, direction), MOST_REACHED));
        cursor = behindEdge(cursor, direction);
        ended = cursor.start >= cursor.end;
        continue;
      }
      const rows = fresh.slice(0, need);
      const left = more || fresh.length > rows.length;
      ended = !left;
      if (rows.length === 0) return rows;
      last = { row, cursor, rows };
      cursor = advanced(cursor, rows, direction);
      row += rows.length;
      // A page that begins with the last row of the one before it has nothing more to say of the limit than that one.
      const unsaid = cutSaidAt === undefined || cutSaidAt >= offset;
      if (row === written && left && unsaid) {
        notices.add(cutByLimit(written));
        cutSaidAt = offset;
      } else if (whole && left && (row === end || bytes >= WHOLE_READ_BYTES)) {
        notices.add(wholeReadCut(row));
        bounded = true;
      }
      return rows;
    }
    return [];
  }

  const fill = () =>
    nextRows().catch((error: unknown) => {
      failed = !closing;
      throw error;
    });

  /** The rows the next page may begin with: the one behind the last that was taken, and that one. */
  function marks(): readonly Mark[] {
    if (last === undefined) return [{ row, cursor, ended }];
    const { rows, cursor: before, row: first } = last;
    const taken = offset + answered - first;
    const at = (count: number): Mark => ({
      row: first + count,
      cursor: advanced(before, rows.slice(0, count), direction),
      ended: false,
    });
    const next = taken === rows.length ? { row, cursor, ended } : at(taken);
    return taken === 0 ? [next] : [at(taken - 1), next];
  }

  const asked = storageWord(send);
  const first = await fill();
  const storage = await asked;
  let ready: readonly MessageRow[] | undefined = first;
  const firstColumns = [...columns.fixed, ...columns.add(first)];
  if (offset === 0) notices.add(...aboutRange(request, storage, first.length === 0));
  else if (storage === "red") notices.add(STORAGE_RED);

  async function read(): Promise<RowBatch> {
    const rows = ready ?? (await fill());
    ready = undefined;
    const newColumns = columns.add(rows);
    const done = row >= end || ended || bounded;
    // A whole read takes long enough for a part of the storage to go while it lasts.
    if (done && whole && (await storageWord(send)) === "red") notices.add(STORAGE_RED);
    return {
      rows: rows.map((each) => columns.cells(each)),
      done,
      ...(newColumns.length > 0 ? { newColumns } : {}),
    };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const complete = ended && answered === row - offset;
    // A page that failed is asked for again from its first row, which the place kept before it leads to.
    if (!whole && !failed && (!complete || leftOver || row >= end)) {
      const { range: read, replaced } = from;
      positions.keep({ statement, marks: marks(), part, range: read, replaced, cutSaidAt });
    }
    return {
      ...(complete && offset === 0 ? { rowCount: answered } : {}),
      ...(bounded ? { boundApplied: true as const } : {}),
      ...notices.take(),
    };
  }

  const source = readerSource(firstColumns, { read, close }, { sparseRows: true });
  return {
    source: Object.freeze({
      ...source,
      async next(limit: BatchLimit) {
        const batch = await source.next(limit);
        const [alone] = batch.rows;
        answered += batch.rows.length;
        leftOver = batch.rows.length === 1 && alone !== undefined && limit.measure(alone) > limit.maxBytes;
        return batch;
      },
    }),
    pageApplied: !whole,
    ...notices.take(),
  };
}
