/**
 * A caller's statement, its rows read from the server as they are asked for.
 *
 * `pg` hands an answer over at its end, every row of it parsed by then, so a result of a million rows stood in memory
 * before anyone saw its first. `CallerQuery` is `pg`'s own query, which the client drives as it drives any other, with
 * what becomes of a row changed: the rows of the first result go into a row queue, which stops reading the connection
 * while it is full, so the server waits with the rest; and a row nobody will see is dropped before it is parsed. An
 * answer that ends before the queue is full is the one `pg` gives.
 *
 * A STATEMENT IS READ TO ITS END, whatever is read of its rows. The server runs it as its rows are taken, and nothing it
 * sends says that the rest of a statement only reads: `WITH gone AS (DELETE ...) SELECT ... FROM big` deletes after its
 * last row, and a `RETURNING` list may be longer than a page. So one is never stopped for having answered enough, nor for
 * a row too large to be read: whoever reads its rows is told of that (`ROW_TOO_LARGE`) once it ended, or of its own
 * failure where it has one.
 */
import { ROW_QUEUE_BYTES, ROW_QUEUE_ROWS, type RowBatch, type RowQueue, rowQueue } from "@libredb/provider-sdk/calls";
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

/**
 * `pg`'s query with what its types leave out: its client has it send itself (`submit`), and calls the two handlers with
 * each such message of its answer.
 */
const DriverQuery = Query as unknown as new (
  statement: QueryConfig,
  values: unknown[] | undefined,
  callback: (error: Error | null | undefined, answer: DriverAnswer) => void,
) => Omit<Query, "submit"> & {
  submit(connection: Connection): Error | null;
  handleRowDescription(message: { readonly fields: readonly PgFieldMetadata[] }): void;
  handleDataRow(message: { readonly length: number }): void;
};

/** The rows `pg` holds of the results beside the first one. */
interface RowsAside {
  readonly results: Set<DriverResult>;
  rows: number;
  bytes: number;
}

/** One statement of a caller's on its way: sent by handing it to the client's `query`. */
export class CallerQuery extends DriverQuery implements LargeRowTaker {
  /** The columns of its first result that has any, once the server described them. */
  columns: readonly PgFieldMetadata[] | undefined;

  private readonly queue: RowQueue;
  /** What `pg` answered, once the statement ended. */
  private answer: DriverAnswer | undefined;
  /** The result `pg` put the last row into. */
  private filled: DriverResult | undefined;
  /** The result `pg` makes of the first one, once a row of it came. */
  private first: DriverResult | undefined;
  /** Whether the rows that come now are the first result's. */
  private inFirst = false;
  /** Whether anyone will still read the first result's rows. */
  private wanted = true;
  /** Whether one of them was too large, so that nobody will. */
  private refused = false;
  /** How many rows of the first result the server sent, read or not. */
  private sent = 0;
  /** How many results with columns the server described after it. */
  private later = 0;
  /** The rows held beside the first result's; undefined once they were let go, and none is held from then on. */
  private aside: RowsAside | undefined = { results: new Set(), rows: 0, bytes: 0 };

  /** `failure` answers what a failure `pg` reports is thrown as. */
  constructor(
    client: Pick<Client, "connection">,
    statement: QueryConfig,
    values: unknown[] | undefined,
    failure: (error: Error) => Error,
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
    this.on("row", (_row, result) => {
      this.filled = result as DriverResult;
    });
  }

  /** Whether the statement ended without a failure. */
  get ended(): boolean {
    return this.answer !== undefined;
  }

  /** Whether the statement ended and every result it has is held, so that `whole` answers them. */
  get isWhole(): boolean {
    return this.ended && this.leftOut === 0;
  }

  /** How many results with columns are held no more: every one after the first, once their rows were let go. */
  get leftOut(): number {
    return this.aside === undefined ? this.later : 0;
  }

  /** The first result's count: the server's own, or its rows' where the command names none, as an EXPLAIN. */
  get count(): number {
    return this.first?.rowCount ?? this.sent;
  }

  /**
   * Settles once the statement ended, or once its first result has as many rows here as the queue holds.
   *
   * @throws The statement's failure.
   */
  firstPart(): Promise<void> {
    return this.queue.filled();
  }

  /** The answer as `pg` gives it, where it `isWhole` and no row of it was read. */
  async whole(): Promise<DriverAnswer> {
    const { rows } = await this.queue.read();
    // Before the ones it has: `pg` makes one result of a command and all the reads that rules added to it.
    if (this.first !== undefined) this.first.rows = [...rows, ...this.first.rows];
    return this.answer!;
  }

  /** The next rows of the first result, the only ones held from here on, `done` once the statement ended. */
  next(): Promise<RowBatch> {
    this.dropAside();
    return this.queue.read();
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
    const described = message.fields.length > 0;
    this.inFirst = described && this.columns === undefined;
    if (this.inFirst) this.columns = message.fields;
    else if (described) this.later += 1;
  }

  override handleDataRow(message: { readonly length: number }): void {
    if (this.inFirst) this.sent += 1;
    if (this.inFirst ? !this.wanted : this.aside === undefined) return;
    const result = this.resultOf(message);
    // `pg` could not read a cell of the row: it passes over the ones that follow and fails once the statement ended.
    if (result === undefined) return;
    if (!this.inFirst) {
      this.holdAside(result, message.length);
      return;
    }
    this.first = result;
    this.queue.push(result.rows.pop()!, message.length);
  }

  /** The result `pg` put the row of `message` into, or undefined where it could not read it. */
  private resultOf(message: { readonly length: number }): DriverResult | undefined {
    this.filled = undefined;
    super.handleDataRow(message);
    return this.filled;
  }

  /** Counts the row just put into `result`, and lets go of all such rows once they are as many as the queue holds. */
  private holdAside(result: DriverResult, bytes: number): void {
    const aside = this.aside!;
    aside.results.add(result);
    aside.rows += 1;
    aside.bytes += bytes;
    if (aside.rows >= ROW_QUEUE_ROWS || aside.bytes >= ROW_QUEUE_BYTES) this.dropAside();
  }

  private dropAside(): void {
    for (const result of this.aside?.results ?? []) result.rows = [];
    this.aside = undefined;
  }
}
