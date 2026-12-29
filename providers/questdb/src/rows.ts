/**
 * The rows of one answer, read from its connection as Studio asks for them. The server writes them one after the other
 * and waits while nobody reads, so a large result never stands in memory whole.
 *
 * An error may come behind rows; the end of such an answer is read by a rule of its own. A row that is too short is kept
 * back.
 */
import type { RowBatch } from "@libredb/provider-sdk/calls";
import { type AnswerParts, jsonListReader } from "@libredb/provider-sdk/net";
import {
  errorAtEnd,
  errorOf,
  headColumns,
  type HeadColumn,
  jsonOf,
  memberOf,
  parsed,
  type ServerError,
  TAIL_BYTES,
} from "./answer";
import { notQuestdb, QuestdbError } from "./errors";
import { convertersOf } from "./values";

const MAX_ROW_MIB = 16;
const MAX_REST_MIB = 4;
const MAX_COLUMNS = 10_000;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this package reads.`;
const REST_TOO_LARGE = `What stands beside the rows of this answer is larger than ${MAX_REST_MIB} MiB, the most this package reads.`;
const TOO_MANY_COLUMNS = `This result has more than ${MAX_COLUMNS.toLocaleString("en-US")} columns. Name the ones to read.`;
const BROKE_OFF = "The answer broke off before its end, so the rows shown are not all.";

/** What a run needs of its answer beside its body. */
export interface RowsInput {
  readonly answer: Pick<AnswerParts, "read" | "close">;
  /** The failure of an error the server wrote into the answer. */
  readonly failure: (error: ServerError) => QuestdbError;
}

/** The last bytes of a text that comes in parts, however small these are. */
function createTail() {
  const ring = Buffer.alloc(TAIL_BYTES);
  let at = 0;
  let full = false;
  return {
    take(part: Buffer): void {
      const last = part.subarray(-TAIL_BYTES);
      const copied = last.copy(ring, at);
      last.copy(ring, 0, copied);
      full ||= at + last.length >= TAIL_BYTES;
      at = (at + last.length) % TAIL_BYTES;
    },
    text: (): string =>
      Buffer.concat([ring.subarray(full ? at : 0, full ? TAIL_BYTES : 0), ring.subarray(0, at)]).toString("utf8"),
  };
}

export class AnswerRows {
  private readonly reader = jsonListReader("dataset", parsed);
  private readonly tail = createTail();
  private held: (readonly unknown[])[] = [];
  private head: readonly HeadColumn[] | undefined;
  private convert: ReturnType<typeof convertersOf> = [];
  /** Whether a row lacked cells or the list was no JSON, so nothing after it is a row. */
  private broken = false;
  private ended = false;
  private read = 0;
  private word: "ddl" | "dml" | undefined;

  constructor(private readonly input: RowsInput) {}

  /** The columns, once `begin` found a list of rows. */
  get columns(): readonly HeadColumn[] | undefined {
    return this.head;
  }

  /** What a statement without rows was: one that changes tables or one that changes rows. */
  get write(): "ddl" | "dml" | undefined {
    return this.word;
  }

  /** The number of rows, once the answer ended. */
  get rowCount(): number | undefined {
    return this.ended ? this.read : undefined;
  }

  /** The places in their rows of the arrays that stayed the text the server wrote, since a row had too many items. */
  get textPlaces(): ReadonlySet<number> {
    return this.reader.textPlaces;
  }

  /** Whether the text of the answer is complete, so that nothing of the statement is left to run. */
  get complete(): boolean {
    return this.ended || this.reader.end() !== null;
  }

  /** Reads until the first rows came, or the answer ended; `listed` is told once its list of rows began. */
  async begin(listed: () => void): Promise<void> {
    let told = false;
    // oxlint-disable no-await-in-loop -- one part after the other, as the answer gives them.
    while (!this.ended && (this.held.length === 0 || this.complete)) {
      await this.more();
      if (told || this.head === undefined || this.complete) continue;
      told = true;
      listed();
    }
    // oxlint-enable no-await-in-loop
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
    this.input.answer.close();
  }

  /** Takes one part of the answer. */
  private async more(): Promise<void> {
    const part = await this.input.answer.read();
    if (part === null) {
      this.end();
      this.ended = true;
      return;
    }
    this.tail.take(part);
    if (this.broken) return;
    let rows: unknown[] = [];
    try {
      rows = this.reader.take(part);
    } catch (error) {
      if (error instanceof QuestdbError) throw error;
      this.broken = true;
    }
    if (this.reader.unfinished > MAX_ROW_MIB * 1_048_576) throw new QuestdbError("byte-budget-refusal", ROW_TOO_LARGE);
    if (this.reader.rest > MAX_REST_MIB * 1_048_576) throw new QuestdbError("byte-budget-refusal", REST_TOO_LARGE);
    this.readHead();
    for (const row of rows) this.keep(row);
  }

  private readHead(): void {
    if (this.head !== undefined) return;
    const text = this.reader.head();
    if (text === null) return;
    const columns = headColumns(jsonOf(text));
    if (columns === undefined || columns.length === 0) throw notQuestdb();
    if (columns.length > MAX_COLUMNS) throw new QuestdbError("byte-budget-refusal", TOO_MANY_COLUMNS);
    this.head = columns;
    this.convert = convertersOf(columns);
  }

  private keep(row: unknown): void {
    if (this.broken) return;
    const { length } = this.convert;
    if (!Array.isArray(row) || row.length > length) throw notQuestdb();
    if (row.length < length) {
      this.broken = true;
      return;
    }
    this.held.push(this.convert.map((convert, at) => convert(row[at])));
    this.read += 1;
  }

  /** What the end of the answer says. */
  private end(): void {
    const body = jsonOf(this.reader.end() ?? "");
    const error = errorOf(body) ?? (this.head === undefined ? undefined : errorAtEnd(this.tail.text()));
    if (error !== undefined) throw this.input.failure(error);
    if (this.head === undefined) {
      this.word = (["ddl", "dml"] as const).find((word) => typeof memberOf(body, word) === "string");
      if (this.word === undefined) throw notQuestdb();
      return;
    }
    if (this.broken || body === undefined) throw new QuestdbError("connection", BROKE_OFF);
  }
}
