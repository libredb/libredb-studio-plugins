/**
 * An editor's statement on a read-only connection: run in a read-only transaction of the server, which refuses every
 * write that reaches it, and which is rolled back once the statement has ended, whichever way.
 *
 * The transaction is begun with the first read. The statement is ended before the rollback, since a rollback leaves a
 * statement whose rows are still out running (measured on Presto 0.300 and 0.287). A rollback the server did not
 * confirm takes no row away: the rows were read, nothing was written and the server ends an idle transaction itself, so
 * the answer carries a warning. After a statement that failed it is dropped, since that failure is what the caller
 * asked about.
 */
import {
  type TrinoAnswer,
  type TrinoExecutionStats,
  type TrinoQueryOptions,
  type TrinoTransport,
  TrinoTransportError,
  type TrinoWarning,
} from "./transport";

/** How long a rollback may take, on a deadline of its own: the call's may be the reason it is sent. */
const ROLLBACK_TIMEOUT_MS = 5000;

/**
 * How long the answer to a begin that was sent is waited for once nobody wants the statement, since without the
 * transaction's id nothing can end it, and how long a stop waits for all it ends.
 */
const LATE_ANSWER_MS = 5000;

const UNCONFIRMED: TrinoWarning = Object.freeze({
  code: "TRANSACTION_END_UNCONFIRMED",
  message: "The server has not confirmed the end of the read-only transaction. It ends one that stays idle by itself.",
});

const UNREPORTED: TrinoExecutionStats = Object.freeze({
  state: null,
  elapsedMs: null,
  cpuMs: null,
  queuedMs: null,
  processedRows: null,
  processedBytes: null,
  peakMemoryBytes: null,
});

export class ReadOnlyAnswer implements TrinoAnswer {
  /** The statement's own answer, once its transaction began. */
  private inner: TrinoAnswer | undefined;
  private transactionId: string | undefined;
  private rollingBack: Promise<void> | undefined;
  private isRolledBack = false;
  private isUnconfirmed = false;
  /** The read that has not answered yet. */
  private reading: Promise<unknown> | undefined;
  /** Aborted once the statement is stopped: it and its begin are then not sent where they still wait for a socket. */
  private readonly stopping = new AbortController();

  constructor(
    private readonly transport: TrinoTransport,
    private readonly statement: string,
    private readonly options: TrinoQueryOptions & { readonly signal: AbortSignal },
  ) {}

  /** Whether the statement was read to its end and its transaction was asked to end too. */
  get ended(): boolean {
    return this.inner?.ended === true && this.isRolledBack;
  }
  get rowCount(): number {
    return this.inner?.rowCount ?? 0;
  }
  get rowBytes(): number {
    return this.inner?.rowBytes ?? 0;
  }
  get nextRowBytes(): number | undefined {
    return this.inner?.nextRowBytes;
  }
  get fieldNames(): string[] | null {
    return this.inner?.fieldNames ?? null;
  }
  get columnTypes(): Record<string, string> | null {
    return this.inner?.columnTypes ?? null;
  }
  get queryId(): string {
    return this.inner?.queryId ?? "";
  }
  get operation(): string | null {
    return this.inner?.operation ?? null;
  }
  get affectedRows(): number | null {
    return this.inner?.affectedRows ?? null;
  }
  get textPlaces(): ReadonlySet<number> {
    return this.inner?.textPlaces ?? new Set();
  }
  get warnings(): TrinoWarning[] {
    const warnings = this.inner?.warnings ?? [];
    return this.isUnconfirmed ? [...warnings, UNCONFIRMED] : warnings;
  }
  get stats(): TrinoExecutionStats {
    return this.inner?.stats ?? UNREPORTED;
  }
  get endedTransaction(): boolean {
    return this.inner?.endedTransaction ?? false;
  }

  async read(): Promise<readonly (readonly unknown[])[]> {
    this.refuseStopped();
    if (this.ended) return [];
    const reading = this.readOn();
    this.reading = reading;
    try {
      return await reading;
    } finally {
      this.reading = undefined;
    }
  }

  private async readOn(): Promise<readonly (readonly unknown[])[]> {
    try {
      if (this.inner === undefined) {
        this.transactionId = await this.begin();
        this.refuseStopped();
        this.inner = this.transport.start(this.statement, {
          ...this.options,
          transactionId: this.transactionId,
          untilSent: this.stopping.signal,
        });
      }
      const rows = await this.inner.read();
      if (this.inner.ended) await this.rollBack();
      return rows;
    } catch (error) {
      await this.rollBack();
      throw error;
    }
  }

  /**
   * Begins the transaction. A begin that still waits for a socket is dropped once nobody wants the statement; one that
   * was sent is read to its answer, for the id the rollback needs.
   */
  private async begin(): Promise<string> {
    const unwanted = AbortSignal.any([this.options.signal, this.stopping.signal]);
    const late = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const giveLate = (): void => {
      timer = setTimeout(() => late.abort(unwanted.reason), LATE_ANSWER_MS);
    };
    unwanted.addEventListener("abort", giveLate, { once: true });
    try {
      return await this.transport.beginReadOnlyTransaction(late.signal, unwanted);
    } finally {
      unwanted.removeEventListener("abort", giveLate);
      clearTimeout(timer);
    }
  }

  /**
   * Rolls the transaction back once, where it began: every call waits for the same rollback. One that failed is told by
   * `warnings`, whatever it failed with.
   */
  private async rollBack(): Promise<void> {
    if (this.transactionId === undefined) return;
    this.rollingBack ??= this.transport
      .rollback(this.transactionId, AbortSignal.timeout(ROLLBACK_TIMEOUT_MS))
      .catch(() => {
        this.isUnconfirmed = true;
      });
    await this.rollingBack;
    this.isRolledBack = true;
  }

  private refuseStopped(): void {
    if (!this.stopping.signal.aborted) return;
    throw new TrinoTransportError("cancelled", `The request to ${this.transport.dialect.displayName} was cancelled`);
  }

  /**
   * Ends the statement, then the transaction, and waits for both once. Where a read is under way, the rollback is left
   * to it: it knows when the statement has ended, also after nobody waits any more.
   */
  async stop(): Promise<boolean> {
    if (this.ended) return true;
    let isOver = false;
    const ending = async (): Promise<void> => {
      // Its failure is told by the read that meets it.
      const reading = this.reading?.catch(() => undefined);
      isOver = await this.stopStatement();
      await reading;
      await this.rollBack();
    };
    const late = Promise.withResolvers<void>();
    const timer = setTimeout(late.resolve, LATE_ANSWER_MS);
    await Promise.race([ending(), late.promise]);
    clearTimeout(timer);
    // The wait may end before the rollback's own does.
    this.isUnconfirmed ||= this.transactionId !== undefined && !this.isRolledBack;
    return isOver;
  }

  /** A stop that waits for the statement alone: its transaction ends behind it. */
  cancel(): Promise<boolean> {
    return Promise.race([this.stopStatement(), this.stop()]);
  }

  /** Ends the statement. One that was not submitted yet never is. */
  private async stopStatement(): Promise<boolean> {
    this.stopping.abort();
    return this.inner === undefined || (await this.inner.stop());
  }
}
