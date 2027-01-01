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
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { advanced, behindEdge, type Cursor, edgeOf, type LineRow, seenCount, unseen } from "./cursor";
import { isTooLarge, notVictoriaLogs } from "./errors";
import { createNotices, crowded, cutByLimit, newestRun, noLine, noRange, partOfStorage } from "./notices";
import type { Mark, Positions } from "./positions";
import type { Direction } from "./range-line";
import { pipeFor, rangeOf, timesOf } from "./ranges";
import type { Range, RequestOf } from "./request";
import type { Run } from "./runs";
import { readServerTime } from "./times";

export interface LinesInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  /** Whether the newest lines are ordered by their stream behind their time. */
  readonly sortsByStream: boolean;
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

/** The most lines one request asks for, with those that are read again and the one behind the last. */
const MOST_ASKED = 10_000;
/** The most new lines of a request for a page, and for everything at once, which asks less often. */
const MOST_IN_PART = 1_000;
const MOST_IN_WHOLE_READ = 5_000;
/** What a part that was too large is divided by. */
const PART_CUT = 10;
/** What a part is divided by where the lines that are read again fill it, so that the read still goes on. */
const PART_STEP = 8;
/** The bytes a request aims at, a quarter of what an answer may hold. */
const AIM_BYTES = 8 * 1_048_576;

/** The text that asks for the first `limit` lines of `query`. The line break ends a comment the query may end with. */
function partText(query: string, hasPipes: boolean, direction: Direction, limit: number, sortsByStream: boolean) {
  // Before 1.54 the order by time alone is not enough to get every line of the first nanosecond, and behind a pipe the
  // times have to be brought into one form first.
  const asked = sortsByStream && hasPipes ? `${query}\n| format "<_time>" as _time` : query;
  if (direction === "forward") return `${asked}\n| sort by (_time) limit ${limit}`;
  return `${asked}\n| sort by ${sortsByStream ? "(_time desc, _stream_id)" : "(_time) desc"} limit ${limit}`;
}

/** The lines of an answer, each inside `window`, in the order that was asked for, and no more than `limit`. */
function rowsOf({ lines }: Answer, { start, end }: Range, direction: Direction, limit: number): readonly LineRow[] {
  if (lines.length > limit) throw notVictoriaLogs();
  let before: bigint | undefined;
  return lines.map((fields) => {
    const ns = readServerTime(fields.get("_time") ?? "");
    if (ns === undefined || ns < start || ns >= end) throw notVictoriaLogs();
    if (before !== undefined && ns !== before && ns > before === (direction === "backward")) throw notVictoriaLogs();
    before = ns;
    return { ns, fields };
  });
}

/** What one part of a read brought. */
interface Part {
  readonly fresh: readonly LineRow[];
  /** Whether more lines may stand behind these. */
  readonly full: boolean;
}

export async function readLines(input: LinesInput): Promise<Read> {
  const { send, sortsByStream, positions, run, request, page } = input;
  const { query, direction, allowsPartial } = request;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const written = request.limit ?? Number.POSITIVE_INFINITY;
  /** The number of the row the page ends before. */
  const end = Math.min(offset + wanted, written);
  /** The most new lines of a part, lowered by one that was too large. */
  const mostInPart = "unlimited" in page ? MOST_IN_WHOLE_READ : MOST_IN_PART;

  async function begun() {
    const range = await rangeOf(send, request);
    return {
      mark: { cursor: { ...range.window, seen: new Map() }, ended: false },
      part: mostInPart,
      range,
      replaced: positions.drop(query, range),
      cutSaidAt: undefined,
    };
  }
  const from = offset === 0 ? await begun() : positions.find(query, offset);
  const { told, now, assumed, window } = from.range;

  let { cursor, ended } = from.mark as Pick<Mark, "cursor" | "ended">;
  let { part, cutSaidAt } = from;
  let fits = mostInPart;
  /** Whether the server had too little memory for a part, which a longer one would meet again. */
  let isShortOfMemory = false;
  /** The number of the next row to read. */
  let row = offset;
  /** The last rows that were read, the number of the first of them, and the cursor they were read from. */
  let last: { readonly row: number; readonly cursor: Cursor; readonly rows: readonly LineRow[] } | undefined;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  /** Whether the last of them was larger than what was left of the page, so the host may leave it to the next one. */
  let leftOver = false;
  let closing = false;
  /** Whether a request failed while the host still asked: it is told of a failure then, and not of the rows before. */
  let failed = false;
  /** The request that is out, for the close to wait for. */
  let out: Promise<unknown> = Promise.resolve();
  const columns = createColumns();
  const notices = createNotices();
  if (offset > 0 && from.replaced && told !== undefined) notices.add(newestRun(told));

  /** Takes from the size of an answer how many lines the next one may hold. */
  function sizedBy(count: number, bytes: number): void {
    if (count > 0) part = Math.max(1, Math.floor((AIM_BYTES * count) / bytes));
    // A burst of long lines may be over.
    if (!isShortOfMemory && bytes < AIM_BYTES / 2) fits = Math.min(mostInPart, fits * 2);
  }

  /** The rows behind the cursor that were not read yet: `need` and one more, or fewer. */
  async function ask(need: number): Promise<Part> {
    const seen = seenCount(cursor);
    let most = seen + need + 1;
    for (;;) {
      const limit = Math.min(most, MOST_ASKED);
      // A request's range holds for a query inside of this one too, so that one keeps the range of the run.
      const narrows = request.holdsQuery && (cursor.start !== window.start || cursor.end !== window.end);
      const asked = narrows ? `${query}\n${pipeFor(cursor)}` : query;
      const params = {
        query: partText(asked, request.hasPipes || narrows, direction, limit, sortsByStream),
        ...timesOf(narrows ? window : cursor, now),
      };
      const sent = send({ route: "query", params, answers: "lines" });
      out = sent;
      try {
        // oxlint-disable-next-line no-await-in-loop -- asked again only where the answer before it was too large.
        const answer = await sent;
        const rows = rowsOf(answer, cursor, direction, limit);
        sizedBy(rows.length, answer.bytes);
        notices.add(...partOfStorage(answer.partial, allowsPartial, "lines"));
        return { fresh: unseen(rows, cursor, direction), full: rows.length === limit };
      } catch (error) {
        if (!isTooLarge(error) || limit <= seen + 1) {
          failed = !closing;
          throw error;
        }
        isShortOfMemory ||= error.facts.outOfMemory === true;
        fits = Math.max(1, Math.floor((limit - seen) / PART_CUT));
        most = seen + fits;
      }
    }
  }

  /** Whether a line follows the last one the written limit lets through, where no answer has shown it yet. */
  async function moreFollows(): Promise<boolean> {
    const { fresh, full } = await ask(0);
    if (fresh.length === 0 && full) notices.add(crowded(edgeOf(cursor, direction), MOST_ASKED));
    return fresh.length > 0;
  }

  /** The next rows of the page, none only at its end. */
  async function fill(): Promise<readonly LineRow[]> {
    while (row < end && !ended) {
      // Those that are read again count by their size too.
      const bySize = Math.max(Math.ceil(part / PART_STEP), part - seenCount(cursor));
      const need = Math.min(end - row, bySize, fits);
      // oxlint-disable-next-line no-await-in-loop -- each part begins where the one before it ended.
      const { fresh, full } = await ask(need);
      if (fresh.length === 0 && full) {
        notices.add(crowded(edgeOf(cursor, direction), MOST_ASKED));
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
      // A page that begins with the last row of the one before it has nothing more to say of the limit than that one.
      const unsaid = cutSaidAt === undefined || cutSaidAt >= offset;
      // oxlint-disable-next-line no-await-in-loop -- asked for once, behind the last row.
      if (row === written && !ended && unsaid && (left || (await moreFollows()))) {
        notices.add(cutByLimit(written));
        cutSaidAt = offset;
      }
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
  const firstColumns = columns.add(first);
  if (offset === 0 && told !== undefined) {
    if (assumed) notices.add(noRange(told));
    else if (first.length === 0) notices.add(noLine(told, request.rangeStated && request.namesTime));
  }

  async function read(): Promise<RowBatch> {
    const rows = ready ?? (await fill());
    const newColumns = ready === undefined ? columns.add(rows) : [];
    ready = undefined;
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
    if (!failed && (!whole || leftOver || row >= end)) {
      const { range, replaced } = from;
      positions.keep({ statement: query, marks: marks(), part, range, replaced, cutSaidAt });
    }
    return { ...(whole && offset === 0 ? { rowCount: answered } : {}), ...notices.take() };
  }

  const source = readerSource(firstColumns, { read, close }, { sparseRows: true });
  return {
    source: Object.freeze({
      ...source,
      async next(asked: BatchLimit) {
        const batch = await source.next(asked);
        const [alone] = batch.rows;
        answered += batch.rows.length;
        leftOver = batch.rows.length === 1 && alone !== undefined && asked.measure(alone) > asked.maxBytes;
        return batch;
      },
    }),
    pageApplied: !("unlimited" in page),
    ...notices.take(),
  };
}
