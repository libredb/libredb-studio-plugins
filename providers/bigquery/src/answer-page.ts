/**
 * One page of a result: read from its connection at once and kept as the bytes that came, of which rows are made a slice
 * at a time as they are asked for. As text or values it would take several times that while it waits.
 *
 * Google limits an answer to about 10 MB, but for a row that is larger by itself (`QueryRequest.maxResults` of the API). It
 * counts the values and not their JSON, so many small ones come as more. The row that passes `HELD_BYTES` is let go of, and
 * its page asked for again once that row is read: whatever waits holds no connection, of which there are few, and no more
 * than those bytes.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type RowBatch } from "@libredb/provider-sdk/calls";
import { type AnswerParts, jsonListReader } from "@libredb/provider-sdk/net";
import { jsonSize } from "@libredb/provider-sdk/values";
import { createEnvelope, ROWS } from "./envelope";
import { AnswerTooLargeError, ConnectionError } from "./errors";

const MIB = 1024 * 1024;

/** The bytes of a page that are kept before a row of it is asked for: Google's 10 MB, and room for the JSON of most rows. */
const HELD_BYTES = 12 * MIB;
/** How many bytes rows are made of at a time. */
const SLICE_BYTES = 64 * 1024;
/**
 * The most lists and objects of one large row. Each value of BigQuery's is an object by itself, `{"v":"1"}`, and takes
 * several times its text once it is parsed.
 */
const ROW_MAX_CONTAINERS = 1_000_000;
/** Far deeper than the 15 levels BigQuery nests records. */
const ROW_MAX_DEPTH = 1_000;

const INSTEAD =
  "Select fewer or shorter columns, a part of a long value with SUBSTR, or a part of an array with UNNEST.";
const ROW_TOO_LARGE = `One row of the result is larger than ${PAGE_MAX_BYTES / MIB} MiB as BigQuery sends it, the most that is read of one. ${INSTEAD}`;
const ROW_TOO_MANY = `One row of the result has more than ${ROW_MAX_CONTAINERS.toLocaleString("en-US")} values, arrays and records in it, the most that are read of one. Select a part of an array with UNNEST, or the column as text with TO_JSON_STRING.`;
const REST_TOO_LARGE = `BigQuery sent more than ${HELD_BYTES / MIB} MiB beside the rows of the result, so it was not read. Select fewer columns.`;
export const NO_ANSWER = "BigQuery's answer is not the JSON object of a result, so the result was not read.";

/** The rows in `text`, a list of them. Only a large row can have too many values. */
function parseRows(text: string): unknown {
  if (text.length >= BATCH_MAX_BYTES) {
    const most = { parts: Number.POSITIVE_INFINITY, depth: ROW_MAX_DEPTH, containers: ROW_MAX_CONTAINERS };
    if (jsonSize(text, most).over !== undefined) throw new AnswerTooLargeError(ROW_TOO_MANY);
  }
  return JSON.parse(text);
}

export class AnswerPage {
  /** The bytes that came, and the rows made of them so far, those that were skipped among them. */
  bytes = 0;
  rows = 0;
  /** Whether more came than is kept, so that the rows after the ones it holds are read by asking for the page again. */
  isCut = false;
  private readonly envelope = createEnvelope();
  private reader = jsonListReader(ROWS, parseRows);
  /** What came and was not made rows of: full slices, and the one that fills. */
  private slices: Buffer[] = [];
  private last: Buffer = Buffer.alloc(0);
  private filled = 0;
  private held = 0;
  /** The bytes of the row that was let go of as the page was cut. */
  private letGo = 0;
  private hasEnded = false;
  private isClosed = false;

  /**
   * `over` is called when the answer needs its connection no more. The first `skipped` rows are not answered, and
   * `isAnnounced` says that the size of the row after them was.
   */
  constructor(
    private readonly answer: Pick<AnswerParts, "read" | "close">,
    private readonly over: () => void,
    readonly skipped = 0,
    public isAnnounced = false,
  ) {}

  /**
   * What the page says beside its rows once all of it came, or up to its rows before that. Null where that is no object,
   * or one that broke off, which only this tells: `next` ends there as at the end of a page.
   */
  said(): string | null {
    return this.hasEnded ? this.envelope.whole() : this.envelope.head();
  }

  /** Reads the rest of the page, or `HELD_BYTES` of it and lets go of a row that is not whole then. */
  async fill(): Promise<void> {
    while (!this.isRead && !this.isCut) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
      const part = await this.part();
      if (part === null) return;
      this.keep(part);
      if (this.held >= HELD_BYTES) this.cut();
    }
  }

  /** Reads a cut page to its end for what it says beside its rows, and keeps no more of them. */
  async skim(): Promise<void> {
    while (!this.isRead) {
      // oxlint-disable-next-line no-await-in-loop -- as in `fill`.
      await this.part();
    }
  }

  /**
   * The next rows as the parser reads them, or the size of a large one that is next; `done` once there is none left in
   * what it holds, and in a page that is not filled, in the page.
   */
  async next(): Promise<RowBatch & { readonly rows: readonly unknown[] }> {
    for (;;) {
      if (this.held === 0) {
        if (this.isCut && !this.isAnnounced && this.letGo >= BATCH_MAX_BYTES - SLICE_BYTES) {
          return this.announce(PAGE_MAX_BYTES);
        }
        if (this.isCut || this.isRead) return { rows: [], done: true };
        // oxlint-disable-next-line no-await-in-loop -- more is asked for only once what came was read.
        const part = await this.part();
        if (part !== null) this.keep(part);
        continue;
      }
      const size = this.reader.unfinished + Math.min(this.held, SLICE_BYTES);
      if (size >= BATCH_MAX_BYTES && !this.isAnnounced && this.rows >= this.skipped) {
        return this.announce(this.isRead ? this.reader.unfinished + this.held : PAGE_MAX_BYTES);
      }
      const rows = this.take();
      if (rows.length > 0) return { rows: rows as RowBatch["rows"], done: false };
    }
  }

  /** Lets go of the connection, where the page still holds one. */
  leave(): void {
    if (this.isRead) return;
    this.isClosed = true;
    this.answer.close();
    this.over();
  }

  /** Lets go of the page and of its connection. */
  close(): void {
    this.drop(this.held);
    this.leave();
  }

  /** Whether nothing more is read from the connection. */
  private get isRead(): boolean {
    return this.hasEnded || this.isClosed;
  }

  private announce(bytes: number) {
    this.isAnnounced = true;
    return { rows: [], done: false, nextRowBytes: bytes };
  }

  /** The next part, null at the end. */
  private async part(): Promise<Buffer | null> {
    const part = await this.answer.read();
    if (part === null) {
      this.hasEnded = true;
      this.over();
      return null;
    }
    this.envelope.take(part);
    if (this.envelope.bytes > HELD_BYTES) throw new AnswerTooLargeError(REST_TOO_LARGE);
    this.bytes += part.length;
    return part;
  }

  /** Lets go of the row that is not whole, whose beginning may have been read already. */
  private cut(): void {
    this.isCut = true;
    this.letGo = this.envelope.tail;
    this.drop(Math.min(this.letGo, this.held));
    if (this.held === 0) this.reader = jsonListReader(ROWS, parseRows);
  }

  /** Lets go of the last `bytes` that are held. */
  private drop(bytes: number): void {
    this.held -= bytes;
    let left = bytes;
    while (left > 0) {
      if (this.filled === 0) {
        this.last = this.slices.pop()!;
        this.filled = this.last.length;
      }
      const dropped = Math.min(left, this.filled);
      this.filled -= dropped;
      left -= dropped;
    }
  }

  private keep(part: Buffer): void {
    this.held += part.length;
    for (let from = 0; from < part.length;) {
      if (this.filled === this.last.length) {
        if (this.filled > 0) this.slices.push(this.last);
        // Memory of its own, so that a slice goes as soon as its rows were made, however the parts were cut.
        this.last = Buffer.allocUnsafeSlow(SLICE_BYTES);
        this.filled = 0;
      }
      const copied = part.copy(this.last, this.filled, from);
      this.filled += copied;
      from += copied;
    }
  }

  /** The rows that end in the next slice, but those to skip. */
  private take(): unknown[] {
    let slice = this.slices.shift();
    if (slice === undefined) {
      slice = this.last.subarray(0, this.filled);
      this.last = Buffer.alloc(0);
      this.filled = 0;
    }
    this.held -= slice.length;
    const rows = this.parsed(slice);
    if (this.reader.unfinished > PAGE_MAX_BYTES) throw new AnswerTooLargeError(ROW_TOO_LARGE);
    const first = Math.max(0, this.skipped - this.rows);
    this.rows += rows.length;
    if (rows.length <= first) return [];
    this.isAnnounced = false;
    return first === 0 ? rows : rows.slice(first);
  }

  private parsed(slice: Buffer): unknown[] {
    try {
      return this.reader.take(slice);
    } catch (error) {
      throw error instanceof SyntaxError ? new ConnectionError(NO_ANSWER) : error;
    }
  }
}
