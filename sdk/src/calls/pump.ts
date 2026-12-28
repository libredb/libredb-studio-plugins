/**
 * The result pump, the host's side of a result source: run in the host's copy of the SDK so every package's batches are
 * measured by one rule.
 *
 * `pumpRows` pulls one batch at a time, the pull being the credit, measures and checks every batch, hands its rows on,
 * cuts the page by size, and closes the source once on every path. `pumpPage` is `pumpRows` that keeps the rows it is
 * handed, for a host that needs them as values. The pump never keeps a source open across pages, and it starts no pull
 * once the call's signal has aborted or its deadline has passed.
 *
 * Each row is measured once: every pull's limit carries the pump's own measure for that pull (`BatchLimit.measure`),
 * a source sizes each row it answers with it, and the pump takes the size its measure recorded for that same row array
 * and measures any other row itself. A pull's measure answers only during its pull. The measure stops at the page's
 * byte limit: it reads a row's cells in order only until the size passes that limit, and answers one byte more than
 * the limit for a larger row, so its work is bounded by the page and not by the row.
 */
import { encodedLengthWithin, encodedSparseRowLengthWithin } from "../values/codec";
import { checkNewColumns, checkSourceEnd } from "./answers";
import { refuseCallStart } from "./deadline";
import { isPlainRecord, pointerTo, readOwn, valueOf } from "./records";
import { type CallRefusal, CallRefusalError } from "./refusals";
import type { BatchLimit, CallContext, Column, ResultSource, SourceEnd } from "./types";

/** Why a page ended: the source had no row left, the page held its rows, or it held its bytes. */
export const PAGE_ENDS = Object.freeze(["done", "row-limit", "byte-limit"] as const);

export type PageEnd = (typeof PAGE_ENDS)[number];

/** One page of a result, as the pump assembled it. */
export interface Page {
  readonly rows: readonly (readonly unknown[])[];
  /** The sum of the rows' sizes, each as wide as the result was with its batch. */
  readonly bytes: number;
  readonly end: PageEnd;
  /**
   * The columns the page's rows brought (`RowBatch.newColumns`), which come after the source's own; absent where they
   * brought none. A row of a batch before one of them lacks it.
   */
  readonly newColumns?: readonly Column[];
  /** What the source said as it closed; absent where it said nothing. */
  readonly sourceEnd?: SourceEnd;
}

/** One page of a result whose rows were handed on as they were read: a page, with a count in the place of its rows. */
export interface PumpedRows extends Omit<Page, "rows"> {
  readonly rows: number;
}

/** What the pump may take into one page. The host passes `PAGE_MAX_BYTES` and `BATCH_MAX_BYTES`. */
export interface PumpLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly batchMaxBytes: number;
}

const LIMIT_NAMES = Object.freeze(["maxRows", "maxBytes", "batchMaxBytes"] as const);

/** The members of a batch; the last two it has only where it says something by them. */
const BATCH_MEMBERS: readonly string[] = Object.freeze(["rows", "done", "newColumns", "nextRowBytes"]);

/**
 * A batch read as a plain record: `rows`, an array, `done`, a boolean, `newColumns` as it stands, and whether it states
 * `nextRowBytes`, a positive count of a batch that is not done; each data. Or its refusals.
 */
type BatchRead =
  | {
      readonly kind: "read";
      readonly rows: readonly unknown[];
      readonly done: boolean;
      readonly newColumns: unknown;
      readonly announcesRow: boolean;
    }
  | { readonly kind: "refused"; readonly refusals: readonly CallRefusal[] };

function readBatch(batch: unknown): BatchRead {
  if (!isPlainRecord(batch)) return { kind: "refused", refusals: [{ rule: "batch-malformed", pointer: "" }] };
  const refusals: CallRefusal[] = [];
  const malformed = (pointer: string): void => {
    refusals.push({ rule: "batch-malformed", pointer });
  };
  for (const key of Object.getOwnPropertyNames(batch)) if (!BATCH_MEMBERS.includes(key)) malformed(pointerTo("", key));
  const rows = readOwn(batch, "rows");
  const done = readOwn(batch, "done");
  const newColumns = readOwn(batch, "newColumns");
  const nextRowBytes = readOwn(batch, "nextRowBytes");
  const rowsValue = rows.kind === "data" && Array.isArray(rows.value) ? (rows.value as readonly unknown[]) : undefined;
  const doneValue = done.kind === "data" && typeof done.value === "boolean" ? done.value : undefined;
  if (rowsValue === undefined) malformed("/rows");
  if (doneValue === undefined) malformed("/done");
  if (newColumns.kind === "accessor") malformed("/newColumns");
  const size = valueOf(nextRowBytes);
  const announcesRow = nextRowBytes.kind === "accessor" || size !== undefined;
  if (announcesRow && (doneValue !== false || !Number.isSafeInteger(size) || (size as number) <= 0)) {
    malformed("/nextRowBytes");
  }
  if (rowsValue === undefined || doneValue === undefined || refusals.length > 0) return { kind: "refused", refusals };
  return { kind: "read", rows: rowsValue, done: doneValue, newColumns: valueOf(newColumns), announcesRow };
}

const MEASURE_AFTER_PULL =
  "A pull's row measure was called after its pull answered, a defect of the result source: a source sizes each row with the measure of the pull that answers it.";

/** The pump's row measure for one pull, and the sizes it recorded, read back in the order measured. */
interface PullMeasure {
  /**
   * The size of `row` up to the page's byte limit, and one more than that limit for a larger row, recorded with the row
   * array; throws once the pull ended.
   */
  readonly measure: (row: readonly unknown[]) => number;
  /**
   * The size of `row`, a row of the pull's batch read in order: the size recorded for that same array at the cursor,
   * which then moves past it, or, for any other row, the pump's own measure of it.
   */
  readonly sizeOf: (row: readonly unknown[]) => number;
  /** Drops the records, so the measure throws from then on. */
  readonly end: () => void;
}

/**
 * A new measure for one pull, sizing each row with `rowLength`. The cursor only moves forward, so a source that answers
 * the rows it measured, in the order it measured them, has each one's size taken once; a copy of a measured row, a row
 * measured in another pull, a row answered twice or a row measured out of that order is measured by the pump, at the
 * cost of one more measure. Every measure stops at `maxBytes`, the page's byte limit, answering `maxBytes + 1` for a
 * larger row.
 */
function pullMeasure(maxBytes: number, rowLength: (row: readonly unknown[], limit: number) => number): PullMeasure {
  let measured: (readonly unknown[])[] = [];
  let sizes: number[] = [];
  let ended = false;
  let cursor = 0;
  return {
    measure(row) {
      if (ended) throw new Error(MEASURE_AFTER_PULL);
      const size = rowLength(row, maxBytes);
      measured.push(row);
      sizes.push(size);
      return size;
    },
    sizeOf(row) {
      if (cursor < measured.length && measured[cursor] === row) {
        cursor += 1;
        return sizes[cursor - 1];
      }
      return rowLength(row, maxBytes);
    },
    end() {
      ended = true;
      measured = [];
      sizes = [];
    },
  };
}

/** The columns of a result as the pump knows them so far. */
interface PumpedColumns {
  /** How many cells a row has. */
  readonly width: number;
  /**
   * `columns`, what a batch that holds `rows` rows says it adds, read against the names the result has.
   *
   * @throws {CallRefusalError} For columns that cannot be read, or that a batch of this result cannot add.
   */
  added(columns: unknown, rows: number): readonly Column[];
  /** Has every later row as wide as with `columns`. */
  widen(columns: readonly Column[]): void;
}

const NO_COLUMNS: readonly Column[] = Object.freeze([]);

/** The columns of `source`, a result whose rows are sparse where `sparse` is true: only such a one adds any. */
function pumpedColumns(source: ResultSource, sparse: boolean): PumpedColumns {
  let { length: width } = source.columns;
  /** The names so far, of a result that adds any. */
  const names = new Set(sparse ? source.columns.map(({ name }) => name) : []);
  return {
    get width() {
      return width;
    },
    added(columns, rows) {
      if (columns === undefined) return NO_COLUMNS;
      const read = checkNewColumns(columns, names);
      if (read.kind === "refused") throw new CallRefusalError(read.refusals);
      const { answer } = read;
      if (answer.length > 0 && (!sparse || rows === 0)) {
        throw new CallRefusalError([{ rule: "batch-malformed", pointer: "/newColumns" }]);
      }
      // A list of the pump's own, copied by its places: the source's may be changed later, and walked by its own code.
      return Object.freeze(Array.from({ length: answer.length }, (_, index) => answer[index]!));
    },
    widen(columns) {
      width += columns.length;
    },
  };
}

/**
 * One step of the pump: the rows a batch adds to the page, their size and the columns they bring, and whether the page
 * ends with it.
 */
interface Step {
  readonly rows: readonly (readonly unknown[])[];
  readonly bytes: number;
  readonly newColumns: readonly Column[];
  readonly end?: PageEnd;
}

/**
 * What `batch`, answered to `limit`, adds to a page that has `bytesLeft` of `maxBytes` left and rows under `columns`,
 * each row sized by `sizeOf`, which answers `maxBytes + 1` for a row larger than the page. `owesRow` says that the batch
 * before it held none and said the size of this one's row. A refusal states a size only when every row of the batch was
 * measured within the page's limit, since a larger row's size is not known.
 *
 * @throws {CallRefusalError} For a batch a source should not have answered.
 * @throws {ValueCodecError} For a cell outside the value codec's domain that the measure read.
 */
function step(
  batch: unknown,
  limit: BatchLimit,
  columns: PumpedColumns,
  owesRow: boolean,
  bytesLeft: number,
  maxBytes: number,
  sizeOf: (row: readonly unknown[]) => number,
): Step {
  const read = readBatch(batch);
  if (read.kind === "refused") throw new CallRefusalError(read.refusals);
  const { rows, done } = read;
  if (rows.length > limit.maxRows) {
    throw new CallRefusalError([
      { rule: "batch-over-rows", pointer: "/rows", limit: limit.maxRows, size: rows.length },
    ]);
  }
  const newColumns = columns.added(read.newColumns, rows.length);
  const width = columns.width + newColumns.length;
  const positional: (readonly unknown[])[] = [];
  const refusals: CallRefusal[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = readOwn(rows, String(index));
    if (row.kind === "data" && Array.isArray(row.value) && row.value.length === width) positional.push(row.value);
    else refusals.push({ rule: "row-not-positional", pointer: pointerTo("/rows", index) });
  }
  if (refusals.length > 0) throw new CallRefusalError(refusals);
  if (positional.length === 0 && !done && (owesRow || !read.announcesRow)) {
    throw new CallRefusalError([{ rule: "batch-empty-not-done", pointer: "" }]);
  }
  let bytes = 0;
  let overPage = false;
  for (const row of positional) {
    const size = sizeOf(row);
    if (size > maxBytes) overPage = true;
    bytes += size;
  }
  if (bytes > limit.maxBytes && positional.length > 1) {
    throw new CallRefusalError([
      { rule: "batch-over-bytes", pointer: "/rows", limit: limit.maxBytes, ...(overPage ? {} : { size: bytes }) },
    ]);
  }
  if (bytes > maxBytes) throw new CallRefusalError([{ rule: "row-over-page", pointer: "/rows/0", limit: maxBytes }]);
  if (bytes > bytesLeft) return { rows: [], bytes: 0, newColumns: NO_COLUMNS, end: "byte-limit" };
  return { rows: positional, bytes, newColumns, ...(done ? { end: "done" as const } : {}) };
}

/**
 * One page of `source`, pulled one batch at a time and cut by size, the rows of each batch handed to `take` in their
 * order, with what they take of the page's bytes and the columns they bring (`RowBatch.newColumns`), before the next
 * pull and kept by nobody else, so a page takes no more room than `take` makes of it. A batch that adds no row is not
 * handed on, and what `take` throws ends the page as a failure to pull does.
 *
 * Each pull asks for no more than the page has left, `limits.batchMaxBytes` at most, and the limit object it passes is
 * frozen, with a new measure of the pump's own for that pull, which stops at `limits.maxBytes`, and says that the pump
 * reads the size of a row still to come. Every batch is read
 * defensively and measured, each row once: a row the source sized with the pull's measure has the size that measure
 * recorded for that same array, and any other row is measured by the pump. Once the batch is read the pull's measure
 * drops its records and throws if called again. A batch a source should not have answered is refused by name, as is a
 * row larger than the whole page. A batch without a row that says the size of the next one (`RowBatch.nextRowBytes`) is
 * pulled again, once. The page ends when the source is done, when it holds `limits.maxRows` rows, or when it holds
 * `limits.maxBytes` bytes or the next row would not fit.
 *
 * The source's `sparseRows` is read once, before the first pull, by its own data descriptor, so a getter is never
 * called: only an own data `true` measures an absent cell as `null` (`encodedSparseRowLengthWithin`); any other source
 * is measured by `encodedLengthWithin`, which refuses an `undefined` cell.
 *
 * `ctx` is the context of the execute call that answered the source, whose deadline and signal every pull runs under:
 * before each pull the pump refuses, as `checkCallStart` does, a call whose deadline has passed or whose signal has
 * aborted, so no batch is pulled after either. A pull already in flight is not raced here: the host bounds its wait on
 * the whole call with `awaitWithin`.
 *
 * The source is closed exactly once, on every path, and what it says as it closes is read by `checkSourceEnd`. A step's
 * failure is thrown after the close; when the close fails too, an `AggregateError` holds both, the step's first, with
 * the close's as its cause, and a close that fails after a good page throws its error.
 *
 * @throws {RangeError} For a limit that is not a positive safe integer, or a deadline that is not a finite number, a
 * host defect, before any pull.
 * @throws {CallRefusalError} For a batch a source should not have answered, a close that answers what no source says,
 * or a pull that would start after the call's deadline passed or its signal aborted, the signal's reason as its cause.
 */
export async function pumpRows(
  source: ResultSource,
  limits: PumpLimits,
  ctx: Pick<CallContext, "deadline" | "signal">,
  take: (rows: readonly (readonly unknown[])[], bytes: number, newColumns: readonly Column[]) => void,
): Promise<PumpedRows> {
  let rows = 0;
  let bytes = 0;
  const brought: Column[] = [];
  let end: PageEnd | undefined;
  let failure: { readonly error: unknown } | undefined;
  try {
    for (const name of LIMIT_NAMES) {
      if (!Number.isSafeInteger(limits[name]) || limits[name] <= 0) {
        throw new RangeError(`The pump limit ${name} must be a positive safe integer.`);
      }
    }
    const { maxRows, maxBytes, batchMaxBytes } = limits;
    const stated = readOwn(source, "sparseRows");
    const sparse = stated.kind === "data" && stated.value === true;
    const rowLength = sparse ? encodedSparseRowLengthWithin : encodedLengthWithin;
    const columns = pumpedColumns(source, sparse);
    let owesRow = false;
    while (end === undefined) {
      const pull = pullMeasure(maxBytes, rowLength);
      const limit: BatchLimit = Object.freeze({
        maxRows: maxRows - rows,
        maxBytes: Math.min(batchMaxBytes, maxBytes - bytes),
        measure: pull.measure,
        readsNextRowBytes: true,
      });
      refuseCallStart(ctx);
      let added: Step;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one batch at a time: the pull is the credit, so a source holds one batch in flight.
        added = step(await source.next(limit), limit, columns, owesRow, maxBytes - bytes, maxBytes, pull.sizeOf);
      } finally {
        pull.end();
      }
      owesRow = added.rows.length === 0;
      columns.widen(added.newColumns);
      for (const column of added.newColumns) brought.push(column);
      if (added.rows.length > 0) take(added.rows, added.bytes, added.newColumns);
      rows += added.rows.length;
      bytes += added.bytes;
      if (added.end !== undefined) end = added.end;
      else if (rows >= maxRows) end = "row-limit";
      else if (bytes >= maxBytes) end = "byte-limit";
    }
  } catch (error) {
    failure = { error };
  }
  let said: unknown;
  try {
    said = await source.close();
  } catch (closeError) {
    if (failure === undefined) throw closeError;
    throw new AggregateError(
      [failure.error, closeError],
      "Pumping a page failed, and closing its result source failed too.",
      { cause: closeError },
    );
  }
  if (failure !== undefined) throw failure.error;
  const last = checkSourceEnd(said);
  if (last.kind === "refused") throw new CallRefusalError(last.refusals);
  const sourceEnd = last.answer;
  return Object.freeze({
    rows,
    bytes,
    end: end as PageEnd,
    ...(brought.length === 0 ? {} : { newColumns: Object.freeze(brought) }),
    ...(sourceEnd === undefined ? {} : { sourceEnd }),
  });
}

/**
 * `pumpRows` that keeps the rows it is handed: one page of `source` with its rows as values, in the order they came.
 *
 * @throws What `pumpRows` throws.
 */
export async function pumpPage(
  source: ResultSource,
  limits: PumpLimits,
  ctx: Pick<CallContext, "deadline" | "signal">,
): Promise<Page> {
  const rows: (readonly unknown[])[] = [];
  const pumped = await pumpRows(source, limits, ctx, (batch) => {
    for (const row of batch) rows.push(row);
  });
  return Object.freeze({ ...pumped, rows });
}
