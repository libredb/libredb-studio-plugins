/**
 * The rows of one answer, read from its connection as Studio asks for them. The server writes them one after the other
 * and waits while nobody reads, so a large result never stands in memory whole.
 *
 * An answer may take its time to begin, and to end. So its rows can be gathered up to a moment, and read on from there:
 * what was being waited for then is still the next to come.
 */
import type { RowBatch } from "@libredb/provider-sdk/calls";
import { jsonListReader } from "@libredb/provider-sdk/net";
import { exceptionOf, headColumns, type HeadColumn, jsonOf, memberOf } from "./answer";
import type { StatementAnswer } from "./client";
import { notProton, TimeplusError } from "./errors";
import { convertersOf, rowParser, withDigits } from "./values";

const MAX_ROW_MIB = 16;
const MAX_REST_MIB = 4;
const MAX_COLUMNS = 10_000;
/** What is gathered at most before it is handed on. */
const MAX_HELD_ROWS = 10_000;
const MAX_HELD_BYTES = 8 * 1_048_576;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this package reads.`;
const REST_TOO_LARGE = `What stands beside the rows of this answer is larger than ${MAX_REST_MIB} MiB, the most this package reads.`;
const TOO_MANY_COLUMNS = `This result has more than ${MAX_COLUMNS.toLocaleString("en-US")} columns. Name the ones to read.`;
const BROKE_OFF = "The answer broke off before its end, so the rows shown are not all.";
const brokeOff = (): TimeplusError => new TimeplusError("connection", BROKE_OFF, { unsettled: true });
const FORMAT_MEMBER = "x-timeplus-format";

const otherFormat = (format: string): string =>
  `This statement asks for FORMAT${/^\w{1,40}$/.test(format) ? ` ${format}` : ""}, and Studio reads only its own. Leave FORMAT out.`;

/** What a run needs of its answer. */
export interface RowsInput {
  /** The answer once its head came. */
  readonly answer: Promise<Pick<StatementAnswer, "read" | "close" | "headers">>;
  /** The failure of an error the server wrote into the answer. */
  readonly failure: (words: string) => TimeplusError;
  /** How many rows to leave out at first, and the most to take behind them. */
  readonly skip?: number | undefined;
  readonly most?: number | undefined;
}

/** Why the gathering of rows stopped: the answer ended, as much is held as there may be, or its moment came. */
export type Gathered = "ended" | "full" | "time";

export class AnswerRows {
  private readonly keptTexts = new Set<number>();
  private readonly reader;
  private held: (readonly unknown[])[] = [];
  private heldBytes = 0;
  private head: readonly HeadColumn[] | undefined;
  private convert: ReturnType<typeof convertersOf> = [];
  private hasEnded = false;
  private isEmpty = false;
  private isCut = false;
  private read = 0;
  private skipped = 0;
  private totalsRow: unknown;
  /** The part that is being waited for. */
  private pending: Promise<void> | undefined;

  constructor(private readonly input: RowsInput) {
    this.reader = jsonListReader(
      "data",
      rowParser((place) => this.keptTexts.add(place)),
    );
    // An answer nobody came to wait for fails for nobody.
    input.answer.catch(() => undefined);
  }

  /** The columns, once they came. */
  get columns(): readonly HeadColumn[] | undefined {
    return this.head;
  }

  get ended(): boolean {
    return this.hasEnded;
  }

  /** Whether the rows asked for are there and the server may have more. */
  get cut(): boolean {
    return this.isCut;
  }

  /** Whether the answer was one without a word, as a statement that answers no rows has. */
  get empty(): boolean {
    return this.isEmpty;
  }

  /** The number of rows that came so far. */
  get count(): number {
    return this.read;
  }

  /** The row of totals beside the rows, once the answer ended. */
  get totals(): unknown {
    return this.totalsRow;
  }

  /** The places in their rows of the lists and maps that stayed the text the server wrote for their size. */
  get textPlaces(): ReadonlySet<number> {
    return this.reader.textPlaces;
  }

  /** The names of the columns in which a map stayed text because it holds a key twice. */
  get twiceKeyed(): readonly string[] {
    return (this.head ?? []).filter((_, at) => this.keptTexts.has(at)).map(({ name }) => name);
  }

  /** Reads until the answer ended, enough is held, or the moment `until` came, on the clock of `performance.now()`. */
  async gather(until: number): Promise<Gathered> {
    while (!this.hasEnded) {
      if (this.held.length >= MAX_HELD_ROWS || this.heldBytes >= MAX_HELD_BYTES) return "full";
      const left = until - performance.now();
      if (left <= 0) return "time";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"time">((come) => (timer = setTimeout(come, Math.min(left, 2 ** 31 - 1), "time")));
      try {
        // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
        if ((await Promise.race([this.more(), late])) === "time") return "time";
      } finally {
        clearTimeout(timer);
      }
    }
    return "ended";
  }

  /** Reads until the columns came, or the answer ended. */
  async begin(): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    while (!this.hasEnded && this.head === undefined) await this.more();
  }

  /** The rows that came and were not taken yet. */
  take(): readonly (readonly unknown[])[] {
    const rows = this.held;
    this.held = [];
    this.heldBytes = 0;
    return rows;
  }

  /**
   * Takes the last row of an answer that was stopped. The server writes a comma only in front of the next row, so
   * without one the reader still waits for more of it. A row that came in part is none.
   */
  takeLast(): void {
    if (this.hasEnded) return;
    this.hasEnded = true;
    if (this.head === undefined || this.reader.end() !== null) return;
    let last: unknown[] = [];
    try {
      last = this.reader.take(Buffer.from("]"));
    } catch (error) {
      // Behind a comma, or in the middle of a row, the text is no JSON: nothing more came whole.
      if (!(error instanceof SyntaxError)) throw error;
    }
    for (const row of last) this.keep(row);
  }

  /** The next rows, as `RowReader.read` answers them. */
  async next(): Promise<RowBatch> {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    while (!this.hasEnded && this.held.length === 0) await this.more();
    return { rows: this.take(), done: this.hasEnded };
  }

  close(): void {
    this.input.answer.then(
      (answer) => answer.close(),
      () => undefined,
    );
  }

  /** The part that comes next, taken once it came: whoever waits for it waits for the same one. */
  private more(): Promise<void> {
    if (this.pending === undefined) {
      this.pending = this.part().finally(() => (this.pending = undefined));
      // Nobody may be waiting when it fails; whoever asks next reads on and is told.
      this.pending.catch((error: unknown) => (this.failed ??= { error }));
    }
    return this.pending;
  }

  private failed: { readonly error: unknown } | undefined;

  private async part(): Promise<void> {
    if (this.failed !== undefined) throw this.failed.error;
    const answer = await this.input.answer;
    const format = answer.headers[FORMAT_MEMBER];
    if (format !== null && format !== "JSONCompact") throw new TimeplusError("query", otherFormat(format));
    const part = await answer.read();
    // What still came once the last row was taken is no part of the answer.
    if (this.hasEnded) return;
    if (part === null) {
      this.end();
      this.hasEnded = true;
      return;
    }
    const rows = this.taken(part);
    if (this.reader.unfinished > MAX_ROW_MIB * 1_048_576) throw new TimeplusError("byte-budget-refusal", ROW_TOO_LARGE);
    if (this.reader.rest > MAX_REST_MIB * 1_048_576) throw new TimeplusError("byte-budget-refusal", REST_TOO_LARGE);
    this.readHead();
    const { skip = 0, most = Number.POSITIVE_INFINITY } = this.input;
    for (const row of rows) if (this.read < most) this.keep(row);
    if (this.skipped >= skip) this.heldBytes += part.length;
    if (this.head !== undefined && this.read >= most) this.hasEnded = this.isCut = true;
  }

  private taken(part: Buffer): unknown[] {
    try {
      return this.reader.take(part);
    } catch (error) {
      if (error instanceof SyntaxError) throw brokeOff();
      throw error;
    }
  }

  private readHead(): void {
    if (this.head !== undefined) return;
    const text = this.reader.head();
    if (text === null) return;
    const columns = headColumns(jsonOf(text));
    if (columns === undefined || columns.length === 0) throw notProton();
    if (columns.length > MAX_COLUMNS) throw new TimeplusError("byte-budget-refusal", TOO_MANY_COLUMNS);
    this.head = columns;
    this.convert = convertersOf(columns);
  }

  private keep(row: unknown): void {
    if (!Array.isArray(row) || row.length !== this.convert.length) throw notProton();
    if (this.skipped < (this.input.skip ?? 0)) {
      this.skipped += 1;
      return;
    }
    this.held.push(this.convert.map((convert, at) => convert(row[at])));
    this.read += 1;
  }

  /** What the end of the answer says: only a number of rows, or an error, behind the list proves that it is whole. */
  private end(): void {
    if (this.reader.rest === 0) {
      this.isEmpty = true;
      return;
    }
    const body = jsonOf(this.reader.end() ?? "", withDigits);
    const words = exceptionOf(body);
    if (words !== undefined) throw this.input.failure(words);
    if (this.head === undefined && body !== undefined) throw notProton();
    if (this.head === undefined || memberOf(body, "rows") === undefined) {
      throw brokeOff();
    }
    this.totalsRow = memberOf(body, "totals");
  }
}
