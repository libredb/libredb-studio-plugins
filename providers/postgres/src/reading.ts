/**
 * A caller's statement, its rows read from the server as they are asked for.
 *
 * `pg` hands an answer over at its end, every row of it parsed by then, so a result of a million rows stood in memory
 * before anyone saw its first. `CallerQuery` is `pg`'s own query, which the client drives as it drives any other, with
 * what becomes of a row changed: the rows of the first result go into a row queue, which stops reading the connection
 * while it is full, so the server waits with the rest. An answer that ends before the queue is full is the one `pg`
 * gives.
 *
 * A ROW WAITS AS THE SERVER SENT IT, and its values are made as it is handed over: the value of a document or a list can
 * take 40 times as much memory as its text. The documents and lists of a row stay that text where they have too many
 * parts for values to be made of them at all (`staysText` of the SDK).
 *
 * A STATEMENT IS READ TO ITS END, whatever is read of its rows. The server runs it as its rows are taken, and nothing it
 * sends says that the rest of a statement only reads: `WITH gone AS (DELETE ...) SELECT ... FROM big` deletes after its
 * last row, and a `RETURNING` list may be longer than a page. So one is never stopped for having answered enough, nor for
 * a row too large to be read: whoever reads its rows is told of that (`ROW_TOO_LARGE`) once it ended, or of its own
 * failure where it has one.
 */
import {
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
  type RowQueue,
  rowQueue,
  staysText,
} from "@libredb/provider-sdk/calls";
import { type Client, type Connection, Query, type QueryConfig } from "pg";
import type { PgFieldMetadata } from "./column-types";
import { QueryError } from "./errors";
import { type LargeRowTaker, takesLargeRows } from "./messages";

/** What a statement with a row larger than a connection takes (./messages) is answered with. */
export const ROW_TOO_LARGE =
  "The statement ran, but one row of its result is larger than 64 MiB and cannot be read here. Read a part of its largest value, for example with substring(), or its size with octet_length().";

/** One result as `pg` builds it under `rowMode: "array"`: each row holds its values in the order of `fields`. */
export interface DriverResult {
  rows: (readonly unknown[])[];
  fields?: readonly PgFieldMetadata[];
  rowCount: number | null;
}

/** What `pg` answers a text with: the result of its one statement, or one result a statement where it held several. */
export type DriverAnswer = DriverResult | DriverResult[];

/** A row as the server sent it: the text of each cell. */
export type SentRow = readonly (string | null)[];

/** What makes a cell of its text. */
export type CellReader = (text: string) => unknown;

/** The columns of documents and lists, by their place in a row, each with what reads its cells where they stay text. */
export type NestedColumns = ReadonlyMap<number, CellReader>;

/**
 * `pg`'s query with what its types leave out: its client has it send itself (`submit`), and calls the two handlers with
 * each such message of its answer. `_result` is the result it fills now, with what reads each column of the rows that
 * come.
 */
const DriverQuery = Query as unknown as new (
  statement: QueryConfig,
  values: unknown[] | undefined,
  callback: (error: Error | null | undefined, answer: DriverAnswer) => void,
) => Omit<Query, "submit"> & {
  readonly _result: DriverResult & { readonly _parsers?: readonly CellReader[] };
  submit(connection: Connection): Error | null;
  handleRowDescription(message: { readonly fields: readonly PgFieldMetadata[] }): void;
  handleDataRow(message: SentRowMessage): void;
};

/** The message a row comes as, and its size. */
interface SentRowMessage {
  readonly length: number;
  readonly fields: SentRow;
}

/** The rows the server sends after it described their columns, and until it describes others. */
interface DescribedRows {
  /** The result they are of: `pg` makes one of a command and all the reads that rules added to it. */
  readonly result: DriverResult;
  readonly readers: readonly CellReader[];
  readonly nested: NestedColumns;
  /** The ones held here, as the first result's are not: the queue holds those. */
  held: SentRow[];
}

/** The text of each document and list in `row`. */
function textsOf(row: SentRow, nested: NestedColumns): string[] {
  const texts: string[] = [];
  for (const index of nested.keys()) {
    const text = row[index];
    if (typeof text === "string") texts.push(text);
  }
  return texts;
}

/** One statement of a caller's on its way: sent by handing it to the client's `query`. */
export class CallerQuery extends DriverQuery implements LargeRowTaker {
  /** The columns of its first result that has any, once the server described them. */
  columns: readonly PgFieldMetadata[] | undefined;

  private readonly queue: RowQueue;
  /** What `pg` answered, once the statement ended. */
  private answer: DriverAnswer | undefined;
  /** The rows of its results, in the order the server described them. */
  private readonly described: DescribedRows[] = [];
  /** The ones of its first result. */
  private first: DescribedRows | undefined;
  /** Whether the rows that come now are the first result's. */
  private inFirst = false;
  /** The bytes of the first result's rows that came. */
  private came = 0;
  /** Whether anyone will still read the first result's rows. */
  private wanted = true;
  /** Whether one of them was too large, so that nobody will. */
  private refused = false;
  /** How many rows of the first result the server sent, read or not. */
  private sent = 0;
  /** How many results with columns the server described after it. */
  private later = 0;
  /** How much is held beside the first result's rows; undefined once that was let go, and none is held from then on. */
  private aside: { rows: number; bytes: number } | undefined = { rows: 0, bytes: 0 };
  /** The places of the first result's columns whose documents and lists stayed text in a row that was handed over. */
  readonly textPlaces = new Set<number>();

  /**
   * `failure` answers what a failure is thrown as that `pg` reports or that a cell is read with, and `nestedAmong` the
   * columns of documents and lists among the ones the server described just now.
   */
  constructor(
    client: Pick<Client, "connection">,
    statement: QueryConfig,
    values: unknown[] | undefined,
    private readonly failure: (error: Error) => Error,
    private readonly nestedAmong: (fields: readonly PgFieldMetadata[]) => NestedColumns,
  ) {
    super(statement, values, (error, answer) => {
      if (error) {
        this.wanted = false;
        this.dropAside();
        this.queue.fail(failure(error));
      } else {
        this.answer = answer;
        if (this.refused) this.queue.fail(new QueryError(ROW_TOO_LARGE));
        else this.queue.end();
      }
    });
    // Read at each call: `pg` puts another stream in this one's place where the connection goes over to TLS.
    this.queue = rowQueue({
      pause: () => client.connection.stream.pause(),
      resume: () => client.connection.stream.resume(),
    });
  }

  /** Whether the statement ended without a failure. */
  get ended(): boolean {
    return this.answer !== undefined;
  }

  /**
   * Whether the statement ended, every result it has is held and the first had less than the queue holds, so that
   * `whole` answers them.
   */
  get isWhole(): boolean {
    return this.ended && this.leftOut === 0 && this.sent < ROW_QUEUE_ROWS && this.came < ROW_QUEUE_BYTES;
  }

  /** How many results with columns are held no more: every one after the first, once their rows were let go. */
  get leftOut(): number {
    return this.aside === undefined ? this.later : 0;
  }

  /** The first result's count: the server's own, or its rows' where the command names none, as an EXPLAIN. */
  get count(): number {
    return this.first?.result.rowCount ?? this.sent;
  }

  /**
   * Settles once the statement ended, or once its first result has as many rows here as the queue holds.
   *
   * @throws The statement's failure.
   */
  firstPart(): Promise<void> {
    return this.queue.filled();
  }

  /**
   * The answer as `pg` gives it, where it `isWhole` and no row of it was read.
   *
   * @throws The failure to read a cell.
   */
  async whole(): Promise<DriverAnswer> {
    const { rows } = await this.queue.read();
    if (this.first !== undefined) this.first.held = rows as SentRow[];
    for (const described of this.described) {
      const { result, held } = described;
      result.rows = [...result.rows, ...this.valuesOf(described, held)];
    }
    return this.answer!;
  }

  /**
   * The next rows of the first result, the only ones held from here on, `done` once the statement ended. No more of them
   * are read at once than a quarter of a batch, or one that is larger.
   *
   * @throws The statement's failure, or the one to read a cell.
   */
  async next(): Promise<RowBatch> {
    const batch = await this.nextSent();
    return { ...batch, rows: this.read(batch.rows) };
  }

  /**
   * The rows `next` would answer, as the server sent them: `read` makes their values.
   *
   * @throws The statement's failure.
   */
  async nextSent(): Promise<Omit<RowBatch, "rows"> & { readonly rows: readonly SentRow[] }> {
    this.dropAside();
    const batch = await this.queue.read(ROW_QUEUE_BYTES);
    // The queue holds rows of the first result only.
    return { ...batch, rows: batch.rows as readonly SentRow[] };
  }

  /**
   * The values of `rows`, ones of the first result.
   *
   * @throws The failure to read a cell.
   */
  read(rows: readonly SentRow[]): unknown[][] {
    return this.valuesOf(this.first!, rows);
  }

  /**
   * Reads the statement to its end and keeps none of its rows. Its failure is thrown here, unless a call threw it
   * already.
   */
  async rest(): Promise<void> {
    this.wanted = false;
    this.dropAside();
    await this.queue.discard();
  }

  override submit(connection: Connection): Error | null {
    takesLargeRows(connection, this);
    return super.submit(connection);
  }

  passesOver(): boolean {
    if (this.inFirst && this.wanted) return false;
    if (this.inFirst) this.sent += 1;
    // By itself it is more than the rows beside the first result's may take.
    else this.dropAside();
    return true;
  }

  announce(bytes: number): void {
    this.queue.announce(bytes);
  }

  refuse(): void {
    this.sent += 1;
    this.wanted = false;
    this.refused = true;
  }

  override handleRowDescription(message: { readonly fields: readonly PgFieldMetadata[] }): void {
    super.handleRowDescription(message);
    const { fields } = message;
    const result = this._result;
    this.described.push({ result, readers: result._parsers ?? [], nested: this.nestedAmong(fields), held: [] });
    this.inFirst = fields.length > 0 && this.columns === undefined;
    if (this.inFirst) {
      this.columns = fields;
      this.first = this.described.at(-1);
    } else if (fields.length > 0) this.later += 1;
  }

  /** Takes the row in place of `pg`, which would read it at once. */
  override handleDataRow({ fields, length }: SentRowMessage): void {
    if (this.inFirst) {
      this.sent += 1;
      this.came += length;
      if (this.wanted) this.queue.push(fields, length);
    } else if (this.aside !== undefined) {
      this.described.at(-1)!.held.push(fields);
      this.aside.rows += 1;
      this.aside.bytes += length;
      // As many as the queue holds.
      if (this.aside.rows >= ROW_QUEUE_ROWS || this.aside.bytes >= ROW_QUEUE_BYTES) this.dropAside();
    }
  }

  /** The values of `rows`, but for the documents and lists of one that has too many parts, which stay its text. */
  private valuesOf({ readers, nested }: DescribedRows, rows: readonly SentRow[]): unknown[][] {
    try {
      return rows.map((row) => {
        const stays = staysText(textsOf(row, nested));
        return row.map((text, index) => {
          if (text === null) return null;
          const asText = stays ? nested.get(index) : undefined;
          if (asText === undefined) return readers[index]!(text);
          this.textPlaces.add(index);
          return asText(text);
        });
      });
    } catch (error) {
      throw this.failure(error as Error);
    }
  }

  /** Lets go of the rows held beside the first result's. */
  private dropAside(): void {
    for (const described of this.described) described.held = [];
    this.aside = undefined;
  }
}
