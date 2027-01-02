/**
 * The rows of one answer, read from its connection as Studio asks for them, so a large result never stands in memory
 * whole. The rows in front of the page are passed over unread, and behind its last one the connection is closed.
 *
 * An answer that ends in any other way than it should is an error and never a short result, told once the rows before
 * it were read.
 */
import type { Column, JsonCellText, RowBatch } from "@libredb/provider-sdk/calls";
import { Columns } from "./columns";
import { brokeOff, DgraphError, notDgraph } from "./errors";
import { AnswerParser, type Element } from "./json-rows";
import { MOST_ORDERED, type Row, rowOf } from "./members";
import { CUT_AT_1000, readAThousand } from "./notices";
import type { Reading } from "./reading";

/** The most cells of one batch: a node without a value is short, and many of them come at once. */
const BATCH_CELLS = 100_000;
/** What is read before the columns are told, so that the first rows decide their order together. */
const FIRST_ROWS = 500;
const FIRST_LENGTH = 262_144;

export interface RowsPage {
  readonly offset: number;
  /** The most rows, infinite for all. */
  readonly limit: number;
  /** What the query's text says of its answer. */
  readonly reading: Reading;
  /** The failure for what Dgraph says went wrong, as the answer holds it. */
  readonly failed: (said: string) => unknown;
  /** A text of the answer as a sentence may repeat it. */
  readonly filtered: (text: string) => string;
}

export interface AnswerBody {
  /** The bytes that follow, null at their end. */
  read(): Promise<Buffer | null>;
  close(): void;
}

export class AnswerRows {
  /** The texts of the cells whose numbers are shown as texts. */
  readonly jsonTexts: JsonCellText[] = [];
  /** The places of the columns in which a list or an object is shown as its text. */
  readonly textPlaces = new Set<number>();
  private readonly parser = new AnswerParser();
  private readonly known: Columns;
  /** The elements of the page that came and were not answered yet, and how many of them are gone. */
  private held: Element[] = [];
  private gone = 0;
  private heldLength = 0;
  private toPass: number;
  private left: number;
  private given = 0;
  private first: RowBatch & { readonly columns: readonly Column[] } = { rows: [], done: false, columns: [] };
  private isOver = false;
  private failure: unknown;
  private isCut = false;

  constructor(
    private readonly body: AnswerBody,
    private readonly page: RowsPage,
  ) {
    const { blocks, expands } = page.reading;
    this.known = new Columns({ ofBlocks: blocks > 1, sorted: expands });
    this.toPass = page.offset;
    this.left = page.limit;
  }

  /** The columns of the first rows. */
  get columns(): readonly Column[] {
    return this.first.columns;
  }

  /** The number of the query's rows, where the answer ended with this page and none was passed over. */
  get rowCount(): number | undefined {
    return this.isOver && this.page.offset === 0 && this.held.length === this.gone ? this.given : undefined;
  }

  get notices(): readonly string[] {
    return this.isCut ? [CUT_AT_1000] : [];
  }

  /** Reads the first rows, which tell the columns. */
  async begin(): Promise<void> {
    while (this.goesOn && this.held.length < Math.min(FIRST_ROWS, this.left) && this.heldLength < FIRST_LENGTH) {
      // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
      await this.more();
    }
    if (this.held.length === 0 && this.failure !== undefined) throw this.failure;
    const { rows, newColumns = [], done } = this.batch();
    this.first = { rows, done, columns: newColumns };
  }

  /** The next rows, as `RowReader.read` answers them. */
  async next(): Promise<RowBatch> {
    if (this.first.rows.length > 0 || this.first.done) {
      const { rows, done } = this.first;
      this.first = { ...this.first, rows: [], done: false };
      return { rows, done };
    }
    while (this.goesOn && this.held.length === this.gone) {
      // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
      await this.more();
    }
    if (this.held.length === this.gone && this.failure !== undefined) throw this.failure;
    return this.batch();
  }

  close(): void {
    this.held = [];
    this.gone = 0;
    this.body.close();
  }

  /** Whether a part may bring rows of the page. */
  private get goesOn(): boolean {
    return !this.isOver && this.failure === undefined && this.left > this.held.length - this.gone;
  }

  /** Takes one part of the answer. */
  private async more(): Promise<void> {
    let part: Buffer | null;
    try {
      part = await this.body.read();
    } catch (error) {
      if (!(error instanceof DgraphError) || error.facts.isCutShort !== true) throw error;
      this.failure = error;
      return;
    }
    if (part === null) {
      this.end();
      return;
    }
    try {
      this.parser.take(part);
    } catch (error) {
      this.failure = error;
    }
    // What came in front of a failure in the same part is right.
    this.keep(this.parser.found);
  }

  private end(): void {
    const { failure, isWhole, hasData, extensions } = this.parser;
    if (failure !== undefined) this.failure = this.page.failed(failure);
    else if (!isWhole) this.failure = brokeOff();
    else if (!hasData) this.failure = notDgraph();
    else {
      this.isOver = true;
      if (this.page.reading.opensOrder && readAThousand(extensions)) this.isCut = true;
    }
  }

  private keep(elements: readonly Element[]): void {
    for (const element of elements) {
      if (this.toPass > 0) this.toPass -= 1;
      else if (this.held.length - this.gone < this.left) {
        this.held.push(element);
        this.heldLength += element.text.length;
      } else return;
      if (element.isLast && element.place === MOST_ORDERED) this.cut();
    }
  }

  private cut(): void {
    if (this.page.reading.opensOrder) this.isCut = true;
  }

  /** The rows of the elements that are held, as many as a batch may have. */
  private batch(): RowBatch {
    const taken: { readonly block: string; readonly row: Row }[] = [];
    const names = new Set<string>();
    for (; this.gone < this.held.length; this.gone += 1) {
      const { block, text } = this.held[this.gone] as Element;
      const row = rowOf(text, this.page.reading.counts, this.page.filtered);
      const width = Math.max(this.known.count, names.size) + row.members.length;
      if (taken.length > 0 && (taken.length + 1) * width > BATCH_CELLS) break;
      for (const { name } of row.members) names.add(name);
      if (row.hasThousand) this.cut();
      taken.push({ block, row });
    }
    if (this.gone === this.held.length) [this.held, this.gone, this.heldLength] = [[], 0, 0];
    this.left -= taken.length;
    const newColumns = taken.length === 0 ? [] : this.known.add(names);
    const rows = taken.map(({ block, row }) => this.cellsOf(block, row));
    if (this.left === 0) this.close();
    const isLast = this.left === 0 || (this.isOver && this.held.length === 0);
    return { rows, done: isLast, ...(newColumns.length === 0 ? {} : { newColumns }) };
  }

  private cellsOf(block: string, { members }: Row): readonly unknown[] {
    const cells = Array.from<unknown>({ length: this.known.count });
    if (this.page.reading.blocks > 1) cells[0] = block;
    for (const { name, value, text, isText } of members) {
      const column = this.known.placeOf(name);
      cells[column] = value;
      if (text !== undefined) this.jsonTexts.push({ row: this.given, column, text });
      if (isText) this.textPlaces.add(column);
    }
    this.given += 1;
    return cells;
  }
}
