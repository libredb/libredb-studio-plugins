/**
 * The result of an editor's statement whose rows are still coming when the call answers: its first rows are here, and
 * the server waits with the others until Studio asks for them.
 *
 * WHERE IT ENDS. ClickHouse runs one statement a request, and one that writes answers no rows, so it has ended before
 * there is anything to wait for. A statement that only reads (`onlyReads`) is stopped at the close by letting go of its
 * answer, and by a KILL as well: measured on 26.7.1.1315, a server that is writing rows notices the closed connection
 * within 60 ms, but one that still computes the next row went on for as long as it was watched, and a KILL ended it at
 * once. Any other statement is read to its end with its rows dropped.
 *
 * WHILE IT WAITS the server is held in a write and does not look at a KILL: measured, one sent then, `ASYNC` or not,
 * was answered only once the rows were read again or their connection was closed. So the stop of a run reads the rest
 * to nobody (`stop`), and the server's word that the statement was cancelled is at its end. Waiting for as long as the
 * server's `http_send_timeout`, 30 s by default, ends the answer: no setting sent with a request changed that, and
 * `results.ts` tells the wait with the failure.
 */
import { type ResultSource, type RowBatch, readerSource, type SourceEnd } from "@libredb/provider-sdk/calls";
import { readSqlSpan, readSqlWord, type SqlGrammar } from "@libredb/provider-sdk/sql";
import { CLICKHOUSE_SQL_GRAMMAR } from "./agent-read";
import { ClickHouseError, mapClickHouseError, toThrown } from "./errors";
import { ClickHouseBodyLimitError, type ClickHouseComingRows } from "./transport";

/** The first words of the statements that only read, but for `WITH`, which begins a write as well. */
const READING_WORDS: readonly string[] = ["SELECT", "FROM", "SHOW", "DESCRIBE", "DESC", "EXISTS"];

/**
 * ClickHouse's own reading of the two quotes that the package's grammar leaves open for Studio's readers: a backslash
 * escapes the character after it in both, as in a backtick name (measured on 26.7.1.1315).
 */
const CLICKHOUSE_READING: SqlGrammar = {
  ...CLICKHOUSE_SQL_GRAMMAR,
  singleQuoteBackslashEscapes: true,
  doubleQuoteBackslashEscapes: true,
};

/**
 * What opens a quoted text for the server and is code to the SDK's readers (measured there too): the curly quotes, and a
 * dollar sign, whose tag may begin with a digit on the server.
 */
const SERVER_QUOTES: readonly string[] = ["\u2018", "\u201C", "$"];

/** What a pull is told of a run that was stopped where the server did not say so itself. */
const STOPPED = "The run was cancelled, so the rest of its rows was not read";

/**
 * Whether `statement` only reads, by its first word, a byte order mark, comments and opening parentheses aside. The rule
 * is positive, since a statement that only reads is ended where it stands: any other goes on to its own answer.
 */
export function onlyReads(statement: string): boolean {
  let at = statement.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    const span = readSqlSpan(statement, at, CLICKHOUSE_READING);
    if (span !== null && ["whitespace", "line-comment", "block-comment"].includes(span.kind)) at = span.end;
    else if (statement[at] === "(") at += 1;
    else break;
  }
  const first = readSqlWord(statement, at);
  return first?.text === "WITH" ? !mayInsert(statement, first.end) : READING_WORDS.includes(first?.text ?? "");
}

/**
 * Whether a `WITH` may stand before an INSERT, which is all the server takes after its list beside a SELECT and a FROM:
 * whether the code of `statement` from `from` on holds that word. Where the list ends is not read, since an element of it
 * needs no alias. A statement with a quoted text that is not closed, or that only the server knows as one, may insert too.
 */
function mayInsert(statement: string, from: number): boolean {
  for (let at = from; at < statement.length;) {
    // What stands in brackets is code as well, where the SDK's readers answer them as one span.
    const span = statement[at] === "[" ? null : readSqlSpan(statement, at, CLICKHOUSE_READING);
    if (span !== null) {
      if (!span.terminated) return true;
      at = span.end;
      continue;
    }
    const word = readSqlWord(statement, at);
    if (word?.text === "INSERT" || SERVER_QUOTES.includes(statement[at]!)) return true;
    at = word?.end ?? at + 1;
  }
  return false;
}

/** What the rows of a run need of it. */
export interface RowsRun {
  readonly readsOnly: boolean;
  /** Ends the statement on the server, where it may still run although nobody reads its answer. */
  readonly kill: () => Promise<void>;
  /** The run has ended: called once, as the rows are closed. */
  readonly ended: () => void;
}

/** The rows of a statement that still runs. */
export class RunRows {
  /** The read that has not answered yet, if any. */
  private reading: Promise<unknown> = Promise.resolve();
  private done = false;
  private failure: { readonly error: unknown } | undefined;
  /** Whether a call threw the failure. */
  private told = false;
  /** Set once the run was stopped: settles, never rejects, once the answer has ended. */
  private stopped: Promise<void> | undefined;
  private closed = false;

  /** `first` came before the call answered, and `coming` answers the ones after them. */
  constructor(
    private first: readonly (readonly unknown[])[],
    private readonly coming: ClickHouseComingRows,
    private readonly run: RowsRun,
  ) {}

  /** The columns whose lists and maps stayed text (`ClickHouseComingRows`). */
  get textPlaces(): ReadonlySet<number> {
    return this.coming.textPlaces;
  }

  async read(): Promise<RowBatch> {
    if (this.stopped !== undefined) {
      await this.stopped;
      this.told = true;
      throw this.failure?.error ?? new ClickHouseError(STOPPED, "cancelled");
    }
    const { first } = this;
    if (first.length === 0) return this.next();
    this.first = [];
    return { rows: first, done: false };
  }

  /** The run is being stopped: reads the answer to its end for nobody, so that the server looks at its KILL. */
  stop(): void {
    // A close reads what is left itself.
    if (this.closed || this.stopped !== undefined || this.done || this.failure !== undefined) return;
    this.first = [];
    this.stopped = this.readToNobody();
  }

  async close(): Promise<SourceEnd> {
    this.closed = true;
    this.first = [];
    try {
      return await this.end();
    } finally {
      this.run.ended();
    }
  }

  private async end(): Promise<SourceEnd> {
    const { readsOnly } = this.run;
    if (this.stopped !== undefined) {
      await this.stopped;
      if (this.failure === undefined || this.told || readsOnly) return {};
      throw this.failure.error;
    }
    if (this.failure !== undefined) {
      // This side stopped reading, so the server may not know yet that nobody does.
      if (readsOnly && this.failure.error instanceof ClickHouseBodyLimitError) await this.run.kill();
      return {};
    }
    if (!this.done && readsOnly) {
      await this.coming.leave();
      await this.run.kill();
      return {};
    }
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as the answer gives them.
    while (!this.done) await this.next();
    return { rowCount: this.coming.count };
  }

  private async next(): Promise<RowBatch> {
    const batch = this.coming.read();
    this.reading = batch;
    try {
      const { done } = await batch;
      this.done = done;
    } catch (error) {
      this.failure = { error };
      this.told = true;
    } finally {
      // Kept, it would keep the rows it answered.
      this.reading = Promise.resolve();
    }
    return batch;
  }

  private async readToNobody(): Promise<void> {
    try {
      await this.reading;
      if (!this.done) await this.coming.skip();
    } catch (error) {
      this.failure ??= { error };
    }
  }
}

/** The result source over `rows`, its failures as the record throws them. */
export function comingSource(columns: ResultSource["columns"], rows: RunRows, readsOnly: boolean): ResultSource {
  const thrown = async <Answer>(call: Promise<Answer>): Promise<Answer> => {
    try {
      return await call;
    } catch (error) {
      throw toThrown(mapClickHouseError(error));
    }
  };
  return readerSource(
    columns,
    { textPlaces: rows.textPlaces, read: () => thrown(rows.read()), close: () => thrown(rows.close()) },
    readsOnly ? {} : { runsWhole: true },
  );
}
