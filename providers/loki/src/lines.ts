/**
 * Lines read page by page, as Studio asks for them. The server cuts an answer at the number of lines it was asked for
 * and does not say so. So each request asks for one line more than it needs: whether more follow is known from that
 * line and never guessed.
 *
 * A request goes on at the nanosecond where the one before it stopped (cursor.ts), over the range that was fixed when
 * the statement was run. It is sent only for a pull that finds no row held.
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
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { advanced, behindEdge, type Cursor, edgeOf, type Labels, type LineRow, seenCount, unseen } from "./cursor";
import { isTooLarge, LokiError, notLoki } from "./errors";
import { createNotices, crowded, cutByLimit, noLine, noRange } from "./notices";
import type { Mark, Positions } from "./positions";
import type { RequestOf } from "./request";
import type { Run } from "./runs";

/** The most lines one request may ask for, as far as the session knows. */
export interface EntryLimit {
  most: number;
}

export interface LinesInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly entryLimit: EntryLimit;
  readonly positions: Positions;
  readonly run: Run;
  readonly request: RequestOf<"lines">;
  readonly page: PageBound;
}

export interface Read {
  readonly source: ResultSource;
  readonly pageApplied: boolean;
  /** What is known to say before a row is taken. */
  readonly warnings?: readonly Warning[];
}

/** The lines of the first request: few, since the server takes many seconds to say that an answer is too large for it. */
const FIRST_PART = 100;
const MOST_IN_PART = 1_000;
/** What a part that was too large is divided by: the server says so after 17 seconds, so the next one has to fit. */
const PART_CUT = 10;
/** The bytes a request aims at, half of what the server's own parts hand to each other. */
const AIM_BYTES = 2 * 1_048_576;
/** The highest limit of entries a refusal is believed to name. */
const MAX_ENTRY_LIMIT = 1_000_000;

const NANOSECOND = /^[0-9]{1,19}$/;

/** The labels of a stream: the server answers lines that differ in one of theirs as streams of their own. */
function labelsOf(value: unknown): Labels {
  if (!isObject(value)) throw notLoki();
  const labels = Object.entries(value);
  if (!labels.every((label): label is [string, string] => typeof label[1] === "string")) throw notLoki();
  return labels.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The lines of one stream of an answer, each inside `window`. */
function rowsOfStream({ stream: named, values }: JsonObject, { start, end }: Cursor): LineRow[] {
  const labels = labelsOf(named);
  if (!Array.isArray(values)) throw notLoki();
  return values.map((value: unknown) => {
    if (!Array.isArray(value)) throw notLoki();
    const [time, line] = value as unknown[];
    if (typeof time !== "string" || !NANOSECOND.test(time) || typeof line !== "string") {
      throw notLoki();
    }
    const ns = BigInt(time);
    if (ns < start || ns >= end) throw notLoki();
    return { ns, line, labels };
  });
}

/** The lines of an answer in their order: the server groups them by stream. Within a nanosecond its own order stays. */
function rowsOf({ data }: Answer, window: Cursor, backward: boolean): LineRow[] {
  if (!isObject(data) || data.resultType !== "streams") throw notLoki();
  const rows = objectsOf(data.result).flatMap((stream) => rowsOfStream(stream, window));
  return rows.sort((a, b) => (a.ns === b.ns ? 0 : a.ns < b.ns === backward ? 1 : -1));
}

/** The number a refusal names as the most entries, where it is lower than what was asked for. */
function entryLimitIn(error: unknown, asked: number): number | undefined {
  const named = error instanceof LokiError ? error.facts.entryLimit : undefined;
  return named !== undefined && named >= 1 && named <= MAX_ENTRY_LIMIT && named < asked ? named : undefined;
}

export async function readLines(input: LinesInput): Promise<Read> {
  const { send, entryLimit, positions, run, request, page } = input;
  const { query, direction } = request;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const written = request.limit ?? Number.POSITIVE_INFINITY;
  /** The number of the row the page ends before. */
  const end = Math.min(offset + wanted, written);
  if (offset === 0) positions.drop(query);
  const from =
    offset === 0
      ? {
          mark: { cursor: { start: request.start, end: request.end, seen: new Map() }, ended: false },
          part: FIRST_PART,
        }
      : positions.find(query, offset);

  let { cursor, ended } = from.mark as Pick<Mark, "cursor" | "ended">;
  let { part } = from;
  /** The number of the next row to read. */
  let row = offset;
  /** The last rows that were read, the number of the first of them, and the cursor they were read from. */
  let last: { readonly row: number; readonly cursor: Cursor; readonly rows: readonly LineRow[] } | undefined;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  let closing = false;
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  const columns = createColumns();
  const notices = createNotices();

  /** The rows from the cursor on that were not read yet, `need` and one more of them, and whether the answer was full. */
  async function ask(need: number): Promise<{ readonly fresh: readonly LineRow[]; readonly full: boolean }> {
    const seen = seenCount(cursor);
    let most = Number.POSITIVE_INFINITY;
    let relimited = false;
    for (;;) {
      const limit = Math.min(seen + need + 1, most, entryLimit.most);
      const params = {
        query,
        start: String(cursor.start),
        end: String(cursor.end),
        limit: String(limit),
        direction,
      };
      const asked = send({ route: "queryRange", params });
      out = asked;
      try {
        // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after it was refused for its size.
        const answer = await asked;
        const rows = rowsOf(answer, cursor, direction === "backward");
        if (rows.length > limit) throw notLoki();
        if (rows.length > 0) {
          part = Math.min(MOST_IN_PART, Math.max(1, Math.floor((AIM_BYTES * rows.length) / answer.bytes)));
        }
        notices.add(...answer.warnings);
        return { fresh: unseen(rows, cursor, direction), full: rows.length === limit };
      } catch (error) {
        const named = relimited ? undefined : entryLimitIn(error, limit);
        if (named !== undefined) {
          entryLimit.most = named;
          relimited = true;
        } else if (isTooLarge(error) && limit > seen + 1) {
          most = seen + Math.max(1, Math.floor((limit - seen) / PART_CUT));
        } else {
          failed = !closing;
          throw error;
        }
      }
    }
  }

  /** Whether a line follows the last one the written limit lets through, where no answer has shown it yet. */
  async function moreFollows(): Promise<boolean> {
    const { fresh, full } = await ask(0);
    if (fresh.length === 0 && full) notices.add(crowded(edgeOf(cursor, direction), entryLimit.most));
    return fresh.length > 0;
  }

  /** The next rows of the page, none only at its end. */
  async function fill(): Promise<readonly LineRow[]> {
    while (row < end && !ended) {
      const need = Math.min(end - row, part);
      // oxlint-disable-next-line no-await-in-loop -- each part begins where the one before it ended.
      const { fresh, full } = await ask(need);
      if (fresh.length === 0 && full) {
        notices.add(crowded(edgeOf(cursor, direction), entryLimit.most));
        cursor = behindEdge(cursor, direction);
        ended = cursor.start >= cursor.end;
        continue;
      }
      const rows = fresh.slice(0, need);
      const left = fresh.length > rows.length;
      ended = !full && !left;
      if (rows.length === 0) return rows;
      last = { row, cursor, rows };
      cursor = advanced(cursor, rows, direction);
      row += rows.length;
      // oxlint-disable-next-line no-await-in-loop -- asked for once, behind the last row.
      if (row === written && !ended && (left || (await moreFollows()))) notices.add(cutByLimit(written));
      return rows;
    }
    return [];
  }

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

  const first = await fill();
  let ready: readonly LineRow[] | undefined = first;
  const firstColumns = [...columns.fixed, ...columns.add(first)];
  if (offset === 0) {
    if (!request.rangeStated) notices.add(noRange(request.start, request.end));
    else if (first.length === 0) notices.add(noLine(request.start, request.end));
  }

  async function read(): Promise<RowBatch> {
    const rows = ready ?? (await fill());
    ready = undefined;
    const newColumns = columns.add(rows);
    return {
      rows: rows.map((each) => columns.cells(each)),
      done: row >= end || ended,
      ...(newColumns.length > 0 ? { newColumns } : {}),
    };
  }

  async function close(): Promise<SourceEnd> {
    closing = true;
    run.stop();
    // The pull that waits for this request is told how it failed; the close only waits until it is over.
    await out.catch(() => undefined);
    run.end();
    const whole = ended && answered === row - offset;
    // A page that failed is asked for again from its first row, which the place kept before it leads to.
    if (!failed && !(whole && row < end)) positions.keep({ statement: query, marks: marks(), part });
    return { ...(whole && offset === 0 ? { rowCount: answered } : {}), ...notices.take() };
  }

  const source = readerSource(firstColumns, { read, close }, { sparseRows: true });
  return {
    source: Object.freeze({
      ...source,
      async next(asked: BatchLimit) {
        const batch = await source.next(asked);
        answered += batch.rows.length;
        return batch;
      },
    }),
    pageApplied: !("unlimited" in page),
    ...notices.take(),
  };
}
