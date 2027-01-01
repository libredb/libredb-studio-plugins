/**
 * The rows of one answer, read from its connection as Studio asks for them, so a large result never stands in memory
 * whole. The rows in front of the page are passed over as they come, and behind its last one the connection is closed.
 *
 * What the rows are written in is read by a parser (json-rows.ts, triples.ts). An answer that ends in any other way than
 * it should is an error and never a short result, told once the rows before it were read.
 */
import type { Column, RowBatch } from "@libredb/provider-sdk/calls";
import { Tail } from "./broken-end";
import { brokeOff, SparqlError } from "./errors";
import type { Cell } from "./terms";

const MAX_ROW_MIB = 16;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this provider reads.`;
/** The most cells of one batch: rows without a value are short, and many of them come at once. */
const BATCH_CELLS = 100_000;
/** What is still read behind the place an answer broke off at, for the server's words. */
const WORDS_BYTES = 32_768;
/** The rows a column's type is read from. */
const TYPED_ROWS = 100;

/** Reads the rows of one form of answer. */
export interface RowParser<R> {
  /** The rows that ended in `part`, which follows the parts before. */
  take(part: Buffer): readonly R[];
  /** The rows the end of the answer ended. Whether it ended as it should is `broken` then. */
  end(): readonly R[];
  /** Whether what came is no answer of this form any more. Nothing behind that is a row. */
  readonly broken: boolean;
  /** Whether the columns are known. */
  readonly ready: boolean;
  /** The columns, each with the type of its values in `first`. */
  columns(first: readonly R[]): readonly Column[];
  cells(row: R): readonly Cell[];
  /**
   * What the server wrote in the place of the next row, as it stands in `tail`, the last that came of a broken answer.
   *
   * @throws The failure of an answer that never was one of this form.
   */
  wordsIn(tail: Tail): string | undefined;
}

export interface RowsPage {
  readonly offset: number;
  /** The most rows, infinite for all. */
  readonly limit: number;
  /** The words of the server as a sentence may quote them. */
  readonly words: (said: string) => string | undefined;
  /** Told once the first row of the answer came. */
  readonly onRow?: () => void;
}

export interface AnswerBody {
  /** The bytes that follow, null at their end. */
  read(): Promise<Buffer | null>;
  close(): void;
}

/** Refuses a row of which `bytes` came without its end. */
export function checkRowSize(bytes: number): void {
  if (bytes > MAX_ROW_MIB * 1_048_576) throw new SparqlError("byte-budget-refusal", ROW_TOO_LARGE);
}

export class AnswerRows<R> {
  private readonly tail = new Tail();
  /** The rows of the page that came and were not answered yet, and how many of them are gone. */
  private held: readonly R[] = [];
  private gone = 0;
  private toPass: number;
  private left: number;
  private given = 0;
  private known: readonly Column[] | undefined;
  private began = false;
  private ended = false;
  private failure: unknown;

  constructor(
    private readonly body: AnswerBody,
    private readonly parser: RowParser<R>,
    private readonly page: RowsPage,
  ) {
    this.toPass = page.offset;
    this.left = page.limit;
  }

  get columns(): readonly Column[] {
    return this.known ?? [];
  }

  /** The number of the query's rows, where the answer ended with this page and none was passed over. */
  get rowCount(): number | undefined {
    const isAll = this.ended && this.page.offset === 0 && this.given < this.page.limit;
    return isAll ? this.given : undefined;
  }

  /** Reads until the columns are known and the page has a row, or the answer ended. */
  async begin(): Promise<void> {
    while (this.goesOn && (this.known === undefined || (this.left > 0 && !this.hasRows))) await this.more();
    if (this.failure !== undefined && !this.hasRows) throw this.failure;
    if (this.left === 0) this.body.close();
  }

  /** The next rows, as `RowReader.read` answers them. */
  async next(): Promise<RowBatch> {
    while (this.goesOn && this.left > 0 && !this.hasRows) await this.more();
    if (this.left > 0 && !this.hasRows && this.failure !== undefined) throw this.failure;
    const most = Math.max(1, Math.floor(BATCH_CELLS / Math.max(1, this.columns.length)));
    const taken = this.held.slice(this.gone, this.gone + Math.min(most, this.left));
    this.gone += taken.length;
    this.left -= taken.length;
    this.given += taken.length;
    if (this.left === 0) this.close();
    const done = this.left === 0 || (this.ended && !this.hasRows);
    return { rows: taken.map((row) => this.parser.cells(row)), done };
  }

  close(): void {
    this.held = [];
    this.gone = 0;
    this.body.close();
  }

  private get hasRows(): boolean {
    return this.gone < this.held.length;
  }

  private get goesOn(): boolean {
    return !this.ended && this.failure === undefined;
  }

  /** Takes one part of the answer. */
  private async more(): Promise<void> {
    const part = await this.read();
    // Behind a connection that ended early, what came of a row is no row.
    if (part === null && this.failure !== undefined) return;
    const rows = part === null ? this.parser.end() : this.parser.take(part);
    this.keep(rows);
    if (this.parser.broken) await this.breakOff(part !== null);
    else if (part === null) this.ended = true;
    const isTold = rows.length > 0 || !this.goesOn || this.left === 0;
    if (this.known === undefined && this.parser.ready && isTold) {
      this.known = this.parser.columns(rows.slice(0, TYPED_ROWS));
    }
  }

  /** The next part, null at the end, and where the connection ended before it. */
  private async read(): Promise<Buffer | null> {
    try {
      const part = await this.body.read();
      if (part !== null) this.tail.take(part);
      return part;
    } catch (error) {
      if (!(error instanceof SparqlError) || error.facts.brokeOff !== true) throw error;
      this.failure = this.brokenOff();
      return null;
    }
  }

  private keep(rows: readonly R[]): void {
    if (rows.length === 0) return;
    if (!this.began) {
      this.began = true;
      this.page.onRow?.();
    }
    const passed = Math.min(this.toPass, rows.length);
    this.toPass -= passed;
    this.held = passed === 0 ? rows : rows.slice(passed);
    this.gone = 0;
  }

  /** Reads on for the server's words where the answer `goesOn`, and keeps the failure for behind the rows that came. */
  private async breakOff(goesOn: boolean): Promise<void> {
    let bytes = goesOn ? 0 : WORDS_BYTES;
    while (bytes < WORDS_BYTES && this.failure === undefined) {
      const part = await this.read();
      if (part === null) break;
      bytes += part.length;
    }
    this.failure ??= this.brokenOff();
  }

  private brokenOff(): unknown {
    try {
      const said = this.parser.wordsIn(this.tail);
      return brokeOff(said === undefined ? undefined : this.page.words(said));
    } catch (error) {
      return error;
    }
  }
}
