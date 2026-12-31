/**
 * The rows of one answer, read from its connection as Studio asks for them, so a large result never stands in memory
 * whole. The server states at the end how many rows it wrote, and an answer that ends another way is told as one that
 * broke off.
 */
import type { RowBatch } from "@libredb/provider-sdk/calls";
import type { AnswerParts } from "@libredb/provider-sdk/net";
import { errorOf, headColumns, type HeadColumn, jsonOf, outputOf } from "./answer";
import { GreptimedbError, notGreptimedb } from "./errors";
import { Frame } from "./frame";
import { type Converter, convertersOf, placesOfText } from "./values";

const MAX_ROW_MIB = 16;
const MAX_REST_MIB = 4;
const MAX_COLUMNS = 10_000;
/** The most of a part that is read at once: a cell of two bytes can become a text of thirty. */
const SLICE_BYTES = 1_048_576;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this package reads.`;
const REST_TOO_LARGE = `What stands beside the rows of this answer is larger than ${MAX_REST_MIB} MiB, the most this package reads.`;
const TOO_MANY_COLUMNS = `This result has more than ${MAX_COLUMNS.toLocaleString("en-US")} columns. Name the ones to read.`;
const BROKE_OFF = "The answer broke off before its end, so the rows shown are not all.";

/** What a run needs of its answer beside its body. */
export interface RowsInput {
  readonly answer: Pick<AnswerParts, "read" | "close">;
  /** The failure of an error that came as a success. */
  readonly failure: (body: unknown) => GreptimedbError;
}

const brokeOff = (): GreptimedbError => new GreptimedbError("connection", BROKE_OFF, { unsettled: true });

export class AnswerRows {
  private readonly frame = new Frame();
  private part: Buffer = Buffer.alloc(0);
  private held: (readonly unknown[])[] = [];
  private head: readonly HeadColumn[] | undefined;
  private convert: readonly Converter[] = [];
  private ended = false;
  private read = 0;
  private changed: number | undefined;

  constructor(private readonly input: RowsInput) {}

  /** The columns, once `begin` found a list of rows. */
  get columns(): readonly HeadColumn[] | undefined {
    return this.head;
  }

  /** The number of rows a statement without a list of rows changed. */
  get affected(): number | undefined {
    return this.changed;
  }

  /** The number of rows, once the answer ended. */
  get rowCount(): number | undefined {
    return this.ended ? this.read : undefined;
  }

  /** The places in their rows of the documents that stayed the text the server wrote, for their many items or levels. */
  get textPlaces(): ReadonlySet<number> {
    return placesOfText(this.head ?? [], this.frame.textPlaces);
  }

  /** Reads until the first rows came, or the answer ended; `listed` is told once its list of rows began. */
  async begin(listed: () => void): Promise<void> {
    let told = false;
    while (!this.ended && this.held.length === 0) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
      await this.more();
      if (told || this.head === undefined) continue;
      told = true;
      listed();
    }
  }

  /** The rows that came and were not taken yet. */
  take(): readonly (readonly unknown[])[] {
    const rows = this.held;
    this.held = [];
    return rows;
  }

  /** The next rows, as `RowReader.read` answers them. */
  async next(): Promise<RowBatch> {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    while (!this.ended && this.held.length === 0) await this.more();
    return { rows: this.take(), done: this.ended };
  }

  close(): void {
    this.held = [];
    this.part = Buffer.alloc(0);
    this.input.answer.close();
  }

  /** Takes one piece of the answer. */
  private async more(): Promise<void> {
    if (this.part.length === 0) {
      const part = await this.input.answer.read();
      if (part === null) {
        this.end();
        this.ended = true;
        return;
      }
      this.part = part;
    }
    const piece = this.part.subarray(0, SLICE_BYTES);
    this.part = this.part.subarray(SLICE_BYTES);
    this.keep(this.whole(() => this.frame.take(piece)));
    if (this.frame.unfinished > MAX_ROW_MIB * 1_048_576)
      throw new GreptimedbError("byte-budget-refusal", ROW_TOO_LARGE);
    if (this.frame.rest > MAX_REST_MIB * 1_048_576) {
      throw new GreptimedbError("byte-budget-refusal", REST_TOO_LARGE, { unsettled: this.head === undefined });
    }
  }

  /** What `read` finds, or that the answer broke off where its text is no JSON. */
  private whole<Value>(read: () => Value): Value {
    try {
      return read();
    } catch (error) {
      throw error instanceof SyntaxError ? brokeOff() : error;
    }
  }

  private readHead(): void {
    const { head } = this.frame;
    if (this.head !== undefined || head === undefined) return;
    const columns = headColumns(jsonOf(head));
    if (columns === undefined) throw notGreptimedb();
    if (columns.length > MAX_COLUMNS) throw new GreptimedbError("byte-budget-refusal", TOO_MANY_COLUMNS);
    this.head = columns;
    this.convert = convertersOf(columns);
  }

  private keep(rows: readonly unknown[]): void {
    this.readHead();
    const { length } = this.convert;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== length) throw notGreptimedb();
      this.held.push(this.convert.map((convert, at) => convert(row[at])));
    }
    this.read += rows.length;
  }

  /** What the end of the answer says. */
  private end(): void {
    const { rows, end } = this.whole(() => this.frame.end());
    if ("text" in end) {
      const body = jsonOf(end.text);
      if (errorOf(body) !== undefined) throw this.input.failure(body);
      const output = outputOf(body);
      if (output === undefined || !("affected" in output)) throw notGreptimedb();
      this.changed = output.affected;
      return;
    }
    this.keep(rows);
    if (this.head === undefined || end.total !== this.read) throw brokeOff();
  }
}
