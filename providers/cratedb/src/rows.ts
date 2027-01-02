/**
 * The rows of one answer, read from its connection as Studio asks for them, so a large result never stands in memory
 * whole. The server builds an answer before it sends its first byte, so no error comes behind rows, and a statement
 * whose answer has begun has ended.
 */
import type { RowBatch } from "@libredb/provider-sdk/calls";
import { type AnswerParts, jsonListReader } from "@libredb/provider-sdk/net";
import { figureOf, headColumns, type HeadColumn, jsonOf, memberOf, parsedRows } from "./answer";
import { withDigitsAsText } from "./deep";
import { brokeOff, CratedbError, notCratedb } from "./errors";
import { type Converter, convertersOf, numericPlaces } from "./values";

const MAX_ROW_MIB = 16;
const MAX_REST_MIB = 4;
const MAX_COLUMNS = 10_000;
/** The most of a part that is read at once: a cell of one byte can become a text of twenty. */
const SLICE_BYTES = 1_048_576;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this package reads.`;
const REST_TOO_LARGE = `What stands beside the rows of this answer is larger than ${MAX_REST_MIB} MiB, the most this package reads.`;
const TOO_MANY_COLUMNS = `This result has more than ${MAX_COLUMNS.toLocaleString("en-US")} columns. Name the ones to read.`;

/** Whether an answer that begins with `part` may be one of CrateDB, which writes an object and nothing in front of it. */
function isBegun(part: Buffer): true {
  if (part[0] !== 0x7b) throw notCratedb();
  return true;
}

export class AnswerRows {
  private readonly deepPlaces = new Set<number>();
  private readonly reader = jsonListReader("rows", (rows) => this.parse(rows));
  private part: Buffer = Buffer.alloc(0);
  private held: (readonly unknown[])[] = [];
  private head: readonly HeadColumn[] | undefined;
  private convert: readonly Converter[] = [];
  private numeric: ReadonlySet<number> = new Set();
  private begun = false;
  private ended = false;
  private read = 0;
  private stated: number | undefined;

  constructor(private readonly answer: Pick<AnswerParts, "read" | "close">) {}

  /** The columns, once `begin` found them: none for a statement without a result. */
  get columns(): readonly HeadColumn[] {
    return this.head ?? [];
  }

  /** The number the server states at the end, which for a statement without a result counts the rows it changed. */
  get affected(): number | undefined {
    return this.stated;
  }

  /** The number of rows, once the answer ended. */
  get rowCount(): number | undefined {
    return this.ended ? this.read : undefined;
  }

  /** The places in their rows of the documents that stayed the text the server wrote, for their many items or levels. */
  get textPlaces(): ReadonlySet<number> {
    return this.reader.textPlaces.union(this.deepPlaces);
  }

  /** Reads until the first rows came, or the answer ended; `listed` is told once its list of rows began. */
  async begin(listed: () => void): Promise<void> {
    let told = false;
    while (!this.ended && this.held.length === 0) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
      await this.more();
      if (told || this.columns.length === 0) continue;
      told = true;
      listed();
    }
  }

  /** The next rows, as `RowReader.read` answers them. */
  async next(): Promise<RowBatch> {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    while (!this.ended && this.held.length === 0) await this.more();
    const rows = this.held;
    this.held = [];
    return { rows, done: this.ended };
  }

  close(): void {
    this.held = [];
    this.part = Buffer.alloc(0);
    this.answer.close();
  }

  /** Takes one piece of the answer. */
  private async more(): Promise<void> {
    if (this.part.length === 0) {
      const part = await this.answer.read();
      if (part === null) {
        this.end();
        this.ended = true;
        return;
      }
      this.begun ||= isBegun(part);
      this.part = part;
    }
    const piece = this.part.subarray(0, SLICE_BYTES);
    this.part = this.part.subarray(SLICE_BYTES);
    const rows = this.take(piece);
    if (this.reader.unfinished > MAX_ROW_MIB * 1_048_576) throw new CratedbError("byte-budget-refusal", ROW_TOO_LARGE);
    if (this.reader.rest > MAX_REST_MIB * 1_048_576) throw new CratedbError("byte-budget-refusal", REST_TOO_LARGE);
    this.readHead();
    this.keep(rows);
  }

  private take(piece: Buffer): readonly unknown[] {
    try {
      return this.reader.take(piece);
    } catch (error) {
      throw error instanceof SyntaxError ? brokeOff() : error;
    }
  }

  private parse(rows: string): unknown {
    this.readHead();
    return parsedRows(this.numeric.size === 0 ? rows : withDigitsAsText(rows, this.numeric), this.deepPlaces);
  }

  private readHead(): void {
    if (this.head !== undefined) return;
    const text = this.reader.head();
    if (text === null) return;
    const columns = headColumns(jsonOf(text));
    if (columns === undefined) throw notCratedb();
    if (columns.length > MAX_COLUMNS) throw new CratedbError("byte-budget-refusal", TOO_MANY_COLUMNS);
    this.head = columns;
    this.convert = convertersOf(columns);
    this.numeric = numericPlaces(columns);
  }

  private keep(rows: readonly unknown[]): void {
    const { length } = this.convert;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== length) throw notCratedb();
      // A statement without a result answers one row without a cell.
      if (length === 0) continue;
      this.held.push(this.convert.map((convert, at) => convert(row[at])));
      this.read += 1;
    }
  }

  /** What the end of the answer says. */
  private end(): void {
    const text = this.reader.end();
    if (this.head === undefined) throw text === null && this.reader.rest > 0 ? brokeOff() : notCratedb();
    this.stated = text === null ? undefined : figureOf(memberOf(jsonOf(text), "rowcount"));
    if (this.stated === undefined) throw brokeOff();
  }
}
