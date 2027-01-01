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
import { createNotices, crowded, cutByLimit, newestRun, noLine, noRange } from "./notices";
import type { Mark, Positions, Range } from "./positions";
import type { RequestOf } from "./request";
import type { Run } from "./runs";
import { FIRST_NANOSECOND } from "./times";

/** The most lines one request may ask for, as far as the session knows. */
export interface EntryLimit {
  most: number;
}

export interface LinesInput {
  /** Sends within the execute call's time, which the pulls after it share. */
  readonly send: Send;
  readonly entryLimit: EntryLimit;
  /** Whether a full answer of several streams is asked for again, up to its last line. */
  readonly asksTwice: boolean;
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
/**
 * The most lines of a part, with those that are read again: with the one behind them a request asks for 128, up to which
 * the server states that an answer is too large for it. Over that a request may only end with its time.
 */
const MOST_IN_PART = 127;
/** The most in a whole read, where many small requests can take longer than a whole read may. */
const MOST_IN_WHOLE_READ = 1_000;
/**
 * What a request for more lines than that is given, since the server may leave it without an answer: so long, or three
 * times what the answer before it took, where the query itself is slow.
 */
const WIDE_PART_MS = 10_000;
/** What a part that was too large is divided by: the server says so after 17 seconds, so the next one has to fit. */
const PART_CUT = 10;
/** What a part is divided by where the lines that are read again fill it, so that the read still goes on. */
const PART_STEP = 8;
/** The bytes a request aims at, half of what the server answers at once. */
const AIM_BYTES = 2 * 1_048_576;
/** The highest limit of entries a refusal is believed to name. */
const MAX_ENTRY_LIMIT = 1_000_000;

const NANOSECOND = /^[0-9]{1,19}$/;
const ONE = BigInt(1);
const PER_MILLISECOND = BigInt(1_000_000);

/**
 * Where the request for a window begins: at the nanosecond before it, where the window begins at a whole millisecond,
 * so that the lines at its first nanosecond are read as far as the server answers them. What stands before the window
 * is taken out.
 */
const askedFrom = (start: bigint): bigint =>
  start > FIRST_NANOSECOND && start % PER_MILLISECOND === BigInt(0) ? start - ONE : start;

/** The labels of a stream: the server answers lines that differ in one of theirs as streams of their own. */
function labelsOf(value: unknown): Labels {
  if (!isObject(value)) throw notLoki();
  const labels = Object.entries(value);
  if (!labels.every((label): label is [string, string] => typeof label[1] === "string")) throw notLoki();
  return labels.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The lines of one stream of an answer, each inside `window`. */
function rowsOfStream({ stream: named, values }: JsonObject, { start, end }: Range): LineRow[] {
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
function rowsOf({ data }: Answer, window: Range, backward: boolean): LineRow[] {
  if (!isObject(data) || data.resultType !== "streams") throw notLoki();
  const rows = objectsOf(data.result).flatMap((stream) => rowsOfStream(stream, window));
  return rows.sort((a, b) => (a.ns === b.ns ? 0 : a.ns < b.ns === backward ? 1 : -1));
}

const streamsIn = ({ data }: Answer): number => (isObject(data) ? objectsOf(data.result).length : 0);

/** The number a refusal names as the most entries, where it is lower than what was asked for. */
function entryLimitIn(error: unknown, asked: number): number | undefined {
  const named = error instanceof LokiError ? error.facts.entryLimit : undefined;
  return named !== undefined && named >= 1 && named <= MAX_ENTRY_LIMIT && named < asked ? named : undefined;
}

/** What one part of a read brought. */
interface Part {
  readonly fresh: readonly LineRow[];
  /** Whether more lines may stand behind these. */
  readonly full: boolean;
  /** Whether a line is known to stand behind them. */
  readonly follows: boolean;
}

export async function readLines(input: LinesInput): Promise<Read> {
  const { send, entryLimit, asksTwice, positions, run, request, page } = input;
  const { query, direction } = request;
  const { limit: wanted, offset } = "unlimited" in page ? { limit: Number.POSITIVE_INFINITY, offset: 0 } : page;
  const written = request.limit ?? Number.POSITIVE_INFINITY;
  /** The number of the row the page ends before. */
  const end = Math.min(offset + wanted, written);
  const range = { start: request.start, end: request.end };
  const from =
    offset === 0
      ? {
          mark: { cursor: { ...range, seen: new Map() }, ended: false },
          part: FIRST_PART,
          range,
          replaced: positions.drop(query, range),
          cutSaidAt: undefined,
        }
      : positions.find(query, offset);

  let { cursor, ended } = from.mark as Pick<Mark, "cursor" | "ended">;
  let { part, cutSaidAt } = from;
  /** The most lines of a part, lowered for the rest of the page by one that was too large. */
  let fits = "unlimited" in page ? MOST_IN_WHOLE_READ : MOST_IN_PART;
  /** How long the last answer took. */
  let took = 0;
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
  if (offset > 0 && from.replaced) notices.add(newestRun(from.range.start, from.range.end));

  /** The rows behind the cursor that were not read yet: `need` and one more, or fewer. */
  async function ask(need: number): Promise<Part> {
    let seen = seenCount(cursor);
    let wish = seen + need + 1;
    let most = Number.POSITIVE_INFINITY;
    let relimited = false;
    /** What is asked for: all from the cursor on, or the part of it an answer before this one left open. */
    let window: Range = cursor;
    let toward = direction;
    let widened = true;
    let follows = false;
    for (;;) {
      const limit = Math.min(wish, most, entryLimit.most);
      const asked = { start: widened ? askedFrom(window.start) : window.start, end: window.end };
      const params = {
        query,
        start: String(asked.start),
        end: String(asked.end),
        limit: String(limit),
        direction: toward,
      };
      const isWide = fits > MOST_IN_PART && limit - seen > MOST_IN_PART + 1;
      const began = Date.now();
      const sent = send({ route: "queryRange", params }, isWide ? Math.max(WIDE_PART_MS, 3 * took) : undefined);
      out = sent;
      try {
        // oxlint-disable-next-line no-await-in-loop -- asked again only for what the answer before it left open.
        const answer = await sent;
        took = Date.now() - began;
        const all = rowsOf(answer, asked, toward === "backward");
        if (all.length > limit) throw notLoki();
        const rows = all.filter(({ ns }) => ns >= window.start);
        const beside = all.length - rows.length;
        if (rows.length > 0) {
          part = Math.max(1, Math.floor((AIM_BYTES * all.length) / answer.bytes));
        }
        notices.add(...answer.warnings);
        const [nearest, farthest] = [all[0], rows.at(-1)];
        let full = all.length === limit;
        if (asksTwice && full && nearest !== undefined && farthest !== undefined && streamsIn(answer) > 1) {
          if (farthest.ns !== nearest.ns && (toward === "backward" || farthest.ns > window.start)) {
            window = toward === "backward" ? { ...window, start: farthest.ns + ONE } : { ...window, end: farthest.ns };
            wish = 2 * limit;
            follows = true;
            continue;
          }
          if (beside > 0 && toward === "backward") {
            // More of the window's own may stand before those at its last nanosecond. Where the answer cannot grow to
            // hold them all, the next one leaves out the lines before the window.
            if (limit < wish) widened = false;
            wish = 2 * limit;
            continue;
          }
        }
        const fresh = unseen(rows, cursor, direction);
        // Read backward, the lines before the window come last, so each of its own stands in front of them.
        if (beside > 0 && toward === "backward") full = false;
        if (fresh.length > 0) return { fresh, full: full || window !== cursor, follows };
        if (full && beside > 0) {
          // The lines before the window fill the answer: its first nanosecond is read from the other side.
          window = { start: window.start, end: window.start + ONE };
          toward = "backward";
          follows = false;
          continue;
        }
        if (full || window === cursor) return { fresh, full, follows };
        // Every line of that window was read before, so the read goes on behind it.
        cursor =
          direction === "backward"
            ? { start: cursor.start, end: window.start, seen: new Map() }
            : { start: window.end, end: cursor.end, seen: new Map() };
        if (cursor.start >= cursor.end) return { fresh, full: false, follows: false };
        window = cursor;
        toward = direction;
        widened = true;
        follows = false;
        seen = 0;
        wish = need + 1;
        most = fits + 1;
      } catch (error) {
        const named = relimited ? undefined : entryLimitIn(error, limit);
        if (named !== undefined) {
          entryLimit.most = named;
          relimited = true;
        } else if (isTooLarge(error) && limit > seen + 1) {
          fits = Math.max(1, Math.floor((limit - seen) / PART_CUT));
          most = seen + fits;
        } else if (isWide && error instanceof LokiError && error.kind === "timeout") {
          fits = MOST_IN_PART;
          // Those that are read again count too, as in `fill`: over 128 lines the server may say nothing again.
          most = seen < fits ? fits + 1 : seen + fits;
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
      // Those that are read again count too, by size and by number, unless as many stand at one nanosecond.
      const again = seenCount(cursor);
      const bySize = Math.max(Math.ceil(part / PART_STEP), part - again);
      const need = Math.min(end - row, bySize, again < fits ? fits - again : fits);
      // oxlint-disable-next-line no-await-in-loop -- each part begins where the one before it ended.
      const { fresh, full, follows } = await ask(need);
      if (fresh.length === 0 && full) {
        notices.add(crowded(edgeOf(cursor, direction), entryLimit.most));
        cursor = behindEdge(cursor, direction);
        ended = cursor.start >= cursor.end;
        continue;
      }
      const rows = fresh.slice(0, need);
      const left = follows || fresh.length > rows.length;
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
    if (!failed && (!whole || leftOver || row >= end)) {
      const { range: read, replaced } = from;
      positions.keep({ statement: query, marks: marks(), part, range: read, replaced, cutSaidAt });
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
