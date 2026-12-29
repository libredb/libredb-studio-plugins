/**
 * A text on its way through a connection, its rows read from DuckDB as they are asked for: with ./driver.ts the seam
 * that knows `@duckdb/node-api`.
 *
 * The driver's own way to run a text hands over its answer at the end, and a result it holds is outside of DuckDB's
 * memory limit: 3,000,000 rows of 1 KB took 2.6 GB of Studio's memory with a limit of 128 MiB, before the first of
 * them was seen. So a text is taken apart here into its statements, and each runs as a prepared statement whose rows
 * DuckDB makes as they are fetched. One vector of them, 2,048 rows at the most, is held at a time, and of it no more
 * than a part is turned into JavaScript values at once (./cells.ts), when it is asked for. Only the first part is made
 * before that, which tells a small answer from a large one, and it holds no row that is larger than a part.
 *
 * A ROW OF VERY MANY ITEMS. The values of a list or a document take many times what DuckDB holds of it. So where the
 * nested values of a row have more than `ROW_MAX_PARTS` items together, the row shows them as their JSON text, and the
 * result says at its close in which columns.
 *
 * WHAT A TEXT ANSWERS is what the driver's own way answers: the first of its statements that has rows, or the last
 * where none has. Where values are bound they are the last statement's, and it is the one that answers. The statements
 * after the one that answers run once its rows are read, and a failure among them is the text's. A text with a statement
 * that DuckDB cannot read is refused before any of it runs, where the driver's own way runs what stands before it.
 *
 * WHEN A TEXT IS STOPPED. DuckDB makes only the rows of a query as they are fetched, and every other statement has
 * ended when it answers. So closing the result of the last statement of a text before its end leaves out nothing but
 * rows, unless that is a query which holds a statement that writes: DuckDB 2.0 takes a `WITH a AS (INSERT INTO ...)
 * SELECT ...`, and what such a text writes is undone where its rows are not read to the end. So the caller says whether
 * a text may be stopped, and one that may not is read to its end whatever part of its rows is asked for.
 */
import type { DuckDBConnection, DuckDBDataChunk, DuckDBExtractedStatements, DuckDBResult } from "@duckdb/node-api";
import {
  PAGE_MAX_BYTES,
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
  type SourceEnd,
  textInPieces,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { setImmediate as turnOfItsOwn } from "node:timers/promises";
import { type CellDriver, type Cells, cellsOf, PLACE_BYTES, type Size } from "./cells";
import { isInterrupted, QueryCancelledError } from "./errors";

/** What a run reads of the driver's module. */
export interface RunDriver extends CellDriver {
  readonly DuckDBDataChunk: typeof import("@duckdb/node-api").DuckDBDataChunk;
  readonly ResultReturnType: typeof import("@duckdb/node-api").ResultReturnType;
  readonly StatementType: typeof import("@duckdb/node-api").StatementType;
}

// ============================================================================
// One at a time
// ============================================================================

/** The place of one among those that wait for the connection. */
interface Turn {
  /** Settles once every turn before this one is over, or once this one is. */
  readonly come: Promise<void>;
  /** Ends the turn, or gives up the place where it has not come. */
  end(): void;
}

/**
 * The runs of a connection, one at a time in the order they came. DuckDB refuses a statement while the rows of another
 * are still being read on its connection, and lets one wait for another that is running, which takes one of the few
 * threads the whole process has for such calls. So the ones that wait do so here.
 *
 * Whoever uses the session shares the connection, and what runs on it while a transaction is open runs inside that. So
 * from a text that may have begun one until its scope has ended, only the texts of that scope have a turn.
 */
export class Turns {
  private readonly places: { readonly run: DuckDBRun | undefined; readonly call: () => void }[] = [];
  /** What a text may have left open, and the scope that text was of, if it was of one. */
  private transaction: { readonly scope: string | undefined } | undefined;

  /** The runs that have not ended, in the order they came. */
  get runs(): DuckDBRun[] {
    return this.places.flatMap(({ run }) => (run === undefined ? [] : [run]));
  }

  /** A place for `run`, or for one who closes the connection, which waits for the run whose turn it is and no other. */
  take(run?: DuckDBRun): Turn {
    const { promise: come, resolve: call } = Promise.withResolvers<void>();
    const place = { run, call };
    this.places.push(place);
    this.callNext();
    return {
      come,
      end: () => {
        const at = this.places.indexOf(place);
        if (at < 0) return;
        this.places.splice(at, 1);
        call();
        this.callNext();
      },
    };
  }

  /** The scope that has the connection to itself, where one has. */
  get scope(): string | undefined {
    return this.transaction?.scope;
  }

  /** Whether `run` may have a turn, or waits until another's scope has ended. */
  admits(run: DuckDBRun): boolean {
    return this.scope === undefined || run.options.scope === this.scope;
  }

  /** Says that the run whose turn it is, a text of `scope`, may begin a transaction. */
  mayBegin(scope: string | undefined): void {
    this.transaction = { scope };
  }

  /**
   * Whether the end of `scope` may find a transaction: one that its texts left open, or may once those under way have
   * ended, or one of a text without a scope, for which no other end comes.
   */
  mayFind(scope: string): boolean {
    if (this.transaction !== undefined && (this.scope ?? scope) === scope) return true;
    return this.runs.some((run) => run.options.scope === scope);
  }

  /** Has nobody wait for `scope` any longer. What it left open all the same is for the next end to find. */
  ended(scope: string, isStillOpen: boolean): void {
    if (this.scope !== scope) return;
    this.transaction = isStillOpen ? { scope: undefined } : undefined;
    this.callNext();
  }

  /** Says that the connection is closed, and what was open on it is gone. */
  closed(): void {
    this.transaction = undefined;
  }

  private callNext(): void {
    this.places.find(({ run }) => run === undefined || this.admits(run))?.call();
  }
}

// ============================================================================
// A run
// ============================================================================

/** What a run needs of the handle it runs on. */
export interface RunHost {
  readonly turns: Turns;
  /** The open connection, once its database has its part of the memory. The function ends the work on it. */
  work(): Promise<{ readonly connection: DuckDBConnection; readonly over: () => void }>;
  /** What to throw for `error`, the failure of `run`, which has ended with it. */
  failed(run: DuckDBRun, error: unknown): Promise<unknown>;
}

/** What is asked of a run beside its text. */
export interface RunOptions {
  /** The caller's name for the run, which a cancel gives (`DuckDBClient.cancel`). */
  readonly id?: string;
  /** The caller's name for what the run belongs to, whose end ends a transaction the run leaves open. */
  readonly scope?: string;
  /** The values bound to the text's last statement, which is then the one that answers. */
  readonly params?: readonly unknown[];
  /** Whether nothing but rows is left out where the text's last statement answers them and is not read to its end. */
  readonly mayStop?: boolean;
  /** Whether the text ends with its first statement, whatever stands after it. */
  readonly onlyFirst?: boolean;
  /** Whether the text is one of the package's own, through which no caller is told what became of the database. */
  readonly isOwn?: boolean;
}

/** How often a call that is to stop is interrupted: an interrupt that comes before the engine began is lost. */
const INTERRUPT_MS = 50;

/**
 * The rows of one chunk, one after the other as JavaScript values.
 *
 * To make a vector copies its whole column, with every member of its lists. So the vectors here are made once, unless
 * the chunk is to wait for its reader with a large row next: then it waits as DuckDB made it.
 */
class ChunkRows {
  private readonly rowCount: number;
  private next = 0;
  private columns: readonly Cells[] | undefined;
  /** What the next row takes without its texts, once it was measured. */
  private measured: Size | undefined;

  constructor(
    private readonly chunk: DuckDBDataChunk,
    private readonly driver: RunDriver,
  ) {
    this.rowCount = chunk.rowCount;
  }

  /** How many rows are left to read. */
  get left(): number {
    return this.rowCount - this.next;
  }

  /** About how many bytes the next row takes, not counting its texts, which only its reading tells. */
  get nextBytes(): number {
    return this.measure().bytes;
  }

  /**
   * The next row, and about what it takes. The nested values of one with more than `ROW_MAX_PARTS` items are their JSON
   * text, and the places of their columns go into `textPlaces`.
   */
  read(textPlaces: Set<number>): { readonly row: unknown[]; readonly bytes: number } {
    const size = this.measure();
    const at = this.next;
    this.next += 1;
    this.measured = undefined;
    const row = size.items > ROW_MAX_PARTS ? this.asTexts(at, size, textPlaces) : this.asValues(at, size);
    return { row, bytes: size.bytes };
  }

  /** Has the chunk wait for its reader without the copies that its vectors are. */
  wait(): void {
    this.columns = undefined;
  }

  /** Frees the values of the chunk at once. What is left of it the collector frees. */
  close(): void {
    this.chunk.reset();
  }

  private asValues(at: number, size: Size): unknown[] {
    return this.cells().map((column) => column.value(at, size));
  }

  private asTexts(at: number, size: Size, textPlaces: Set<number>): unknown[] {
    let length = 0;
    return this.cells().map((column, place) => {
      const own = { items: 0, bytes: 0 };
      column.measure(at, own);
      if (own.items === 0) return column.value(at, size);
      textPlaces.add(place);
      const text = textInPieces();
      // Studio refuses the row once its texts are too long for a page, so what is left of them need not be written.
      if (length <= PAGE_MAX_BYTES) column.write(at, text);
      const written = text.toString();
      length += written.length;
      return written;
    });
  }

  private measure(): Size {
    if (this.measured !== undefined) return this.measured;
    const columns = this.cells();
    const size = { items: 0, bytes: PLACE_BYTES * (1 + columns.length) };
    for (const column of columns) column.measure(this.next, size);
    this.measured = size;
    return size;
  }

  private cells(): readonly Cells[] {
    if (this.columns !== undefined) return this.columns;
    const own = new this.driver.DuckDBDataChunk(this.chunk.chunk);
    // A text that is a cell by itself is counted by its characters alone.
    this.columns = Array.from({ length: own.columnCount }, (_, at) => cellsOf(own.getColumnVector(at), this.driver, 0));
    return this.columns;
  }
}

/** The rows a run holds between two reads, `done` once the text has ended. */
interface Part {
  readonly rows: unknown[][];
  readonly done: boolean;
}

type BoundValues = Parameters<DuckDBConnection["run"]>[1];

/** How the driver begins to say that DuckDB cannot read a text, before the engine's own words. */
const UNREADABLE = "Failed to extract statements: ";

/** The types of the statements after which a transaction may be open. `EXPLAIN ANALYZE BEGIN` begins one. */
const MAY_BEGIN = ["TRANSACTION", "EXPLAIN"];

/** How DuckDB names every prepared statement where it refuses one, as a write to a database that is read-only. */
const PREPARED_TYPE = 'statement of type "EXECUTE"';

/** `error` in the words it has for the statement as it was written, whose type is `type`. */
function asWritten(error: unknown, type: string): unknown {
  if (!(error instanceof Error) || !error.message.includes(PREPARED_TYPE)) return error;
  return new Error(error.message.replace(PREPARED_TYPE, `statement of type "${type}"`));
}

/** One text of one or several statements on its way. */
export class DuckDBRun {
  /** The names of the answer's columns, a repeated one made unique (`uniqueFieldNames`). Known with the first part. */
  columnNames: string[] = [];
  /** DuckDB's own text for the type of each. */
  columnTypes: string[] = [];
  /** The rows that the statement changed, as the engine counted them. */
  rowsChanged = 0;
  /** Whether the text is read to its end whatever part of its rows is asked for. Known with the first part. */
  runsWhole = true;
  /** The places of the columns in which a row that was read shows its nested values as text. */
  readonly textPlaces = new Set<number>();
  /** Whether a statement has begun that is more than a query. Not one that failed as it began, which DuckDB undoes. */
  mayHaveWritten = false;

  private readonly turn: Turn;
  private connection: DuckDBConnection | undefined;
  /** Ends the work that the run has its part of the memory for. */
  private workOver: (() => void) | undefined;
  private statements: DuckDBExtractedStatements | undefined;
  private statementCount = 0;
  /** The statement to run next. */
  private next = 0;
  /** The result that stands open on the connection, and the chunk of it that is being read. */
  private result: DuckDBResult | undefined;
  private chunk: ChunkRows | undefined;
  /** The answer's first part, until it is read. */
  private first: Part | undefined;
  /** How many rows were read, or let go at the close. */
  private count = 0;
  /** Whether a step is under way, and whether in it a call of the driver, which only an interrupt ends before its time. */
  private stepping = false;
  private calling = false;
  private interrupts: ReturnType<typeof setInterval> | undefined;
  /** Why the run was stopped. */
  private stopped: { readonly reason: unknown } | undefined;
  /** Whether every statement of the text has ended, so that only rows are left to read. */
  private hasRun = false;
  private isOver = false;
  private hasFailed = false;
  /** Settles once the read that is under way does. */
  private reading: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: RunHost,
    private readonly driver: RunDriver,
    private readonly sql: string,
    readonly options: RunOptions = {},
  ) {
    this.turn = host.turns.take(this);
  }

  /** Whether the text ended with every row of its answer in the first part. */
  get isWhole(): boolean {
    return this.first?.done === true;
  }

  /**
   * Runs the text until its answer has a first part here, or ended before that. Where the answer goes on with a row
   * larger than a part, that is not read yet, and the part may have no row.
   */
  async firstPart(): Promise<void> {
    await this.step(async () => {
      await this.turn.come;
      this.goOn();
      const { connection, over } = await this.host.work();
      this.connection = connection;
      this.workOver = over;
      await this.answer();
      this.first = await this.part(true);
    });
  }

  /** The rows that follow, `done` once the text has ended. */
  async read(): Promise<RowBatch> {
    const { first } = this;
    this.first = undefined;
    const isAnswer = first !== undefined && (first.done || first.rows.length > 0);
    const part = isAnswer ? await this.step(async () => first) : await this.step(() => this.part());
    this.count += part.rows.length;
    return part;
  }

  /**
   * Ends the run: a cursor where it stands, and any other once it was read to its end. It throws what the text fails
   * with on the way there, but no failure that a read threw before.
   */
  async close(): Promise<SourceEnd | void> {
    // A fetch that is under way is let end by itself: an interrupt would take an open transaction with it.
    await this.reading;
    if (this.hasFailed) return;
    if (!this.runsWhole) {
      this.end();
      return;
    }
    if (!this.isOver) {
      this.count += this.first?.rows.length ?? 0;
      this.first = undefined;
      await this.step(async () => {
        const passed = await this.passOver();
        this.count += passed;
        await this.runRest();
      });
    }
    this.goOn();
    return { rowCount: this.count };
  }

  /**
   * Cancels what is left to run of the text, and answers whether anything was. A text whose last statement has ended
   * has nothing left but its rows, and is answered.
   */
  cancel(): boolean {
    if (this.hasRun) return false;
    if (this.stopped === undefined) this.stop(new QueryCancelledError("Query was cancelled"));
    return true;
  }

  /** Stops the run wherever it is, so that what is asked of it from here on fails with `reason`. */
  stop(reason: unknown): void {
    if (this.isOver) return;
    if (this.calling && this.interrupts === undefined) {
      this.connection!.interrupt();
      this.interrupts = setInterval(() => this.connection!.interrupt(), INTERRUPT_MS);
    }
    this.stopped = { reason };
    // A step that has the connection ends the run itself (`goOn`), so nobody else has the connection until it has.
    if (!this.stepping || this.connection === undefined) this.end();
  }

  /** Throws the reason of a run that was stopped, unless a cancel came as the text's last statement ended. */
  private goOn(): void {
    // What that did stands, and is answered.
    if (this.hasRun && this.stopped?.reason instanceof QueryCancelledError) this.stopped = undefined;
    if (this.stopped !== undefined) throw this.stopped.reason;
  }

  /** One step of the run at its caller's request, whose failure ends the run. */
  private async step<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const answer = this.tried(work);
    this.reading = answer.then(
      () => {},
      () => {},
    );
    return answer;
  }

  private async tried<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    this.stepping = true;
    try {
      const answer = await work();
      // The interrupt of a stop may come too late for the last call.
      this.goOn();
      return answer;
    } catch (error) {
      this.hasFailed = true;
      this.end();
      const { stopped } = this;
      // A statement that failed by itself as it was being stopped says with what.
      if (stopped !== undefined && (error === stopped.reason || isInterrupted(error))) throw stopped.reason;
      throw await this.host.failed(this, error);
    } finally {
      this.stepping = false;
    }
  }

  /** One call of the driver, which a stop interrupts for as long as it runs. */
  private async call<Answer>(work: (connection: DuckDBConnection) => Promise<Answer>): Promise<Answer> {
    this.goOn();
    this.calling = true;
    try {
      return await work(this.connection!);
    } finally {
      this.calling = false;
      clearInterval(this.interrupts);
      this.interrupts = undefined;
    }
  }

  /** Runs the text up to the statement that answers, and leaves its result open. */
  private async answer(): Promise<void> {
    const { params } = this.options;
    const values = params === undefined ? undefined : ([...params] as BoundValues);
    try {
      this.statements = await this.call((connection) => connection.extractStatements(this.sql));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith(UNREADABLE)) throw new Error(message.slice(UNREADABLE.length), { cause: error });
      // The text has no statement, which the driver has no words for. DuckDB answers it with no column and no row.
      const result = await this.call((connection) => connection.run(this.sql));
      this.result = result;
      this.describe(result);
      return;
    }
    this.statementCount = this.options.onlyFirst === true ? 1 : this.statements.count;
    for (;;) {
      const isLast = this.next === this.statementCount - 1;
      // oxlint-disable-next-line no-await-in-loop -- a statement runs once the one before it has ended.
      const result = await this.execute(isLast ? values : undefined);
      const hasRows = result.returnType === this.driver.ResultReturnType.QUERY_RESULT;
      if (isLast || (hasRows && values === undefined)) {
        this.describe(result);
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await this.passOver();
    }
  }

  /** Runs the next statement of the text, with `values` bound to it where there are any. */
  private async execute(values?: BoundValues): Promise<DuckDBResult> {
    const prepared = await this.call(() => this.statements!.prepare(this.next));
    this.next += 1;
    const type = this.driver.StatementType[prepared.statementType];
    if (MAY_BEGIN.includes(type)) this.host.turns.mayBegin(this.options.scope);
    const { mayHaveWritten } = this;
    if (type !== "SELECT" || this.options.mayStop !== true) this.mayHaveWritten = true;
    try {
      if (values !== undefined) prepared.bind(values);
      const result = await this.call(() => prepared.stream());
      this.result = result;
      this.hasRun = !result.isStreaming && this.next === this.statementCount;
      return result;
    } catch (error) {
      this.mayHaveWritten = mayHaveWritten;
      throw asWritten(error, type);
    } finally {
      prepared.destroySync();
    }
  }

  private describe(result: DuckDBResult): void {
    this.columnNames = uniqueFieldNames(result.columnNames());
    this.columnTypes = result.columnTypes().map(String);
    this.rowsChanged = result.rowsChanged;
    this.runsWhole = !(this.options.mayStop === true && this.next === this.statementCount);
  }

  /**
   * The rows of the answer that follow, and with the last of them the statements after it run to their end. With
   * `isFirst` a row that is larger than a part is left for the next one, also where no row stands before it.
   */
  private async part(isFirst = false): Promise<Part> {
    const part = await this.rowsOn(isFirst);
    if (part.done) await this.runRest();
    return part;
  }

  /** Runs the statements after the one that answered, whose result has ended, and ends the run. */
  private async runRest(): Promise<void> {
    while (this.next < this.statementCount) {
      // oxlint-disable-next-line no-await-in-loop -- a statement runs once the one before it has ended.
      await this.execute();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await this.passOver();
    }
    this.end();
  }

  /** Lets the rows of the open result that are left go by, none of them made values of, and answers how many they were. */
  private async passOver(): Promise<number> {
    let passed = 0;
    do {
      passed += this.chunk?.left ?? 0;
      this.closeChunk();
      // oxlint-disable-next-line no-await-in-loop -- the rows of a result come one vector after the other.
    } while (await this.fetch());
    return passed;
  }

  /** Whether the open result had another chunk, which is then the one being read. The result is closed where not. */
  private async fetch(): Promise<boolean> {
    const chunk = await this.call(() => this.result!.fetchChunk());
    if (chunk !== null && chunk.rowCount > 0) {
      this.chunk = new ChunkRows(chunk, this.driver);
      return true;
    }
    this.closeResult();
    this.hasRun = this.next === this.statementCount;
    return false;
  }

  /** The rows of the open result that follow, as many as make a part, or as there are: the result is closed then. */
  private async rowsOn(isFirst: boolean): Promise<Part> {
    const rows: unknown[][] = [];
    let bytes = 0;
    while (bytes < ROW_QUEUE_BYTES && rows.length < ROW_QUEUE_ROWS) {
      // oxlint-disable-next-line no-await-in-loop -- the rows of a result come one vector after the other.
      if (this.chunk === undefined && !(await this.fetch())) return { rows, done: true };
      const chunk = this.chunk!;
      if (bytes + chunk.nextBytes > ROW_QUEUE_BYTES) {
        // A large row is a part by itself.
        if (isFirst) chunk.wait();
        if (isFirst || rows.length > 0) break;
        // Studio writes the text of a row in the turn of the event loop that made its values, and then lets go of them.
        // So the large rows that many read at once are made one after the other, and never stand beside each other.
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await turnOfItsOwn();
        this.goOn();
      }
      const read = chunk.read(this.textPlaces);
      rows.push(read.row);
      bytes += read.bytes;
      if (chunk.left === 0) this.closeChunk();
    }
    return { rows, done: false };
  }

  private closeChunk(): void {
    this.chunk?.close();
    this.chunk = undefined;
  }

  private closeResult(): void {
    this.closeChunk();
    this.result?.closeSync();
    this.result = undefined;
  }

  /** Gives back all that the run has: its result, its part of the memory and its turn. */
  private end(): void {
    this.isOver = true;
    this.closeResult();
    this.workOver?.();
    this.workOver = undefined;
    this.turn.end();
  }
}
