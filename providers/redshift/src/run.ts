/**
 * One statement from its text to the end of its result: sent once and whole, its rows read as Studio asks for them, and
 * its connection given back as soon as the server is through with it, whoever still reads.
 *
 * A statement that waits is dropped when it is stopped, and touches nothing else. One that runs is stopped in steps,
 * each of which is tried only where the one before it did not end it: the protocol's cancel request, `CANCEL` on the
 * catalog's connection, and the end of its own connection. Its caller is told that it was cancelled when it is over, and
 * is told so where the server never said that it is.
 *
 * Studio may read less than the server sends. The row limit of the protocol asks the server for a page alone. Where a
 * server sends more, or the reader stops early, the rest is dropped as it comes, and cancelled when it goes on.
 */
import {
  BATCH_MAX_BYTES,
  type CallContext,
  type Column,
  type ExecuteAnswer,
  type ExecuteRequest,
  readerSource,
  type ResultSource,
  rowQueue,
  rowsSource,
  type SourceEnd,
  type Warning,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { ResultColumn } from "./columns";
import {
  cancelledError,
  connectionError,
  ConnectionLostError,
  ENDED_FIRST,
  LOST_WHILE_RUNNING,
  NOT_CONFIRMED,
  stopped,
  stoppedUnsent,
  toThrown,
  withWord,
} from "./errors";
import { forAtMost } from "./pause";
import { quoted, type Report } from "./server-failure";
import type { Reading, Session } from "./session";
import { type Lease, SETTLE_MS, type Sessions } from "./sessions";
import type { StatementFacts } from "./statement";
import type { Statement } from "./wire";

/** What the server may still send of a result nobody reads any more before it is asked to stop, and for how long. */
const REST_BYTES = 8 * 1024 * 1024;
const REST_MS = 500;
/** How long a statement has to end after the server took the request to cancel it. */
const CANCELLED_MS = 2_000;

const MAX_WARNINGS = 100;
const WARNING_MAX_CHARACTERS = 4_096;
const TRANSACTION_FAILED =
  "Studio stopped the rest of this result, and the open transaction failed with it: send ROLLBACK to go on.";

/** A statement of the package's own around the user's. */
const own = (text: string): Statement => ({ text, described: false, limit: 0 });

export class Run {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private lease: Lease | undefined;
  /** Settles once the server is through with the statement or its connection is gone. It never fails. */
  private flight: Promise<void> | undefined;
  private over = false;
  private failure: unknown;
  /** Whether what the server still sends is dropped. */
  private dropping = false;
  private halting: Promise<boolean> | undefined;
  private endingEarly: Promise<void> | undefined;
  /** Settles once the requests to stop the statement are over, or their time is, and answers whether they are over. */
  private stopping: Promise<boolean> = Promise.resolve(true);
  private rest: ReturnType<typeof setTimeout> | undefined;
  private restBytes = 0;
  private answering: Promise<ExecuteAnswer> | undefined;
  private columns: readonly ResultColumn[] = [];
  private tag: string | undefined;
  private readonly warnings: Warning[] = [];
  private leftOut = 0;
  private readonly queue = rowQueue({
    pause: () => this.session.pause(),
    resume: () => this.session.resume(),
  });
  private readonly onAbort = (): void => void this.halt();

  /** `ended` is called once nothing of the statement is left on its connection. */
  constructor(
    private readonly sessions: Sessions,
    readonly scope: string | undefined,
    ctx: CallContext,
    private readonly readOnly: boolean,
    private readonly ended: () => void,
  ) {
    this.signal = AbortSignal.any([ctx.signal, this.stop.signal]);
  }

  /** Stops the statement. Settles once it is over, and answers whether it was stopped. */
  async cancel(): Promise<boolean> {
    if (this.over) return false;
    this.stop.abort(cancelledError());
    if (this.flight !== undefined) return this.halt();
    // It waits for a connection, and sends nothing.
    await this.answering?.catch(() => {});
    return true;
  }

  execute(statement: string, facts: StatementFacts, page: ExecuteRequest["page"]): Promise<ExecuteAnswer> {
    this.answering = this.answer(statement, facts, page);
    return this.answering;
  }

  private get session(): Session {
    if (this.lease === undefined) throw new Error("A statement has no connection before it was lent one.");
    return this.lease.held.session;
  }

  private async answer(text: string, facts: StatementFacts, page: ExecuteRequest["page"]): Promise<ExecuteAnswer> {
    const started = performance.now();
    // Studio asks for one row more than it shows, and here for the first page alone.
    const isPage = "limit" in page && (facts.paged || facts.shows);
    try {
      await this.send(text, facts, isPage ? page.limit : Number.POSITIVE_INFINITY);
    } catch (error) {
      this.ended();
      throw toThrown(error);
    }
    try {
      await this.queue.filled();
    } catch (error) {
      throw toThrown(error);
    }
    const told = this.warnings.length;
    return {
      results: [this.source(facts, told)],
      warnings: this.warnings.slice(0, told),
      executionTimeMs: Math.round(performance.now() - started),
      pageApplied: isPage,
    };
  }

  /** Waits for a connection and sends the statement on it, whose first `most` rows are read. @throws {RedshiftError} Where nothing was sent. */
  private async send(text: string, facts: StatementFacts, most: number): Promise<void> {
    const { signal, readOnly } = this;
    const lease = await this.sessions.forStatement(this.scope, signal);
    // Asked again, now that its turn has come.
    if (signal.aborted) {
      lease.release();
      throw stoppedUnsent(signal);
    }
    this.lease = lease;
    if (!facts.reads) lease.held.unchanged = false;
    const statement: Statement = { text, described: true, limit: facts.paged && Number.isFinite(most) ? most : 0 };
    // No document says that every SHOW runs inside a transaction, and the gate knows what a SHOW is.
    const guarded = readOnly && !facts.shows;
    const statements = guarded ? [own("BEGIN READ ONLY"), statement, own("COMMIT")] : [statement];
    const inTransaction = lease.held.session.status === "T";
    signal.addEventListener("abort", this.onAbort, { once: true });
    this.flight = this.session.send(statements, this.reading(most)).then(
      () => this.landed(undefined, inTransaction),
      (error: unknown) => this.landed(error, inTransaction),
    );
    void this.flight.then(() => this.settle());
  }

  private reading(most: number): Reading {
    let taken = 0;
    return {
      columns: (columns) => {
        this.columns = columns;
      },
      begins: (size) => {
        if (this.dropping || taken === most) {
          this.restBytes += size;
          // A statement that writes has no such timer: it runs to its end.
          if (this.restBytes > REST_BYTES && this.rest !== undefined) this.endEarly();
          return false;
        }
        if (size >= BATCH_MAX_BYTES) this.queue.announce(size);
        return true;
      },
      row: (cells, size) => {
        if (this.dropping) return;
        taken += 1;
        this.queue.push(cells, size);
        if (taken === most) this.endSoon();
      },
      notice: (report) => this.warn(report),
      complete: (tag) => {
        this.tag = tag;
      },
    };
  }

  private warn(report: Report): void {
    if (this.warnings.length >= MAX_WARNINGS) {
      this.leftOut += 1;
      return;
    }
    const message = quoted(report.message, this.session.forms).slice(0, WARNING_MAX_CHARACTERS);
    if (message !== "") this.warnings.push({ message });
  }

  /** The server is through with the statement, or its connection is gone. */
  private landed(error: unknown, inTransaction: boolean): void {
    this.over = true;
    this.failure = error;
    clearTimeout(this.rest);
    this.signal.removeEventListener("abort", this.onAbort);
    if (this.leftOut > 0) this.warnings.push({ message: `${this.leftOut} more notices of the server were left out.` });
    if (this.endingEarly !== undefined) {
      // The rows that were asked for are read, so its end is no failure of theirs.
      if (inTransaction && this.session.status === "E") this.warnings.push({ message: TRANSACTION_FAILED });
    } else if (this.halting !== undefined && (error !== undefined || this.columns.length > 0)) {
      const why = stopped(this.signal);
      if (error === undefined) this.queue.fail(withWord(why, ENDED_FIRST));
      else this.queue.fail(error instanceof ConnectionLostError ? withWord(why, NOT_CONFIRMED) : why);
    } else if (error === undefined) {
      this.queue.end();
    } else {
      this.queue.fail(error instanceof ConnectionLostError ? connectionError(LOST_WHILE_RUNNING) : error);
    }
  }

  /** Tidies up behind the statement and gives its connection back. */
  private async settle(): Promise<void> {
    const { lease, session, sessions } = this;
    // One that is still on its way could stop the next statement of the session, so there is none.
    if (!(await this.stopping)) session.destroy();
    if (this.readOnly && session.status !== "I") await sessions.rollback(session);
    lease?.release();
    this.ended();
  }

  /** Drops what is still to come, and stops the statement where that is much or takes long. */
  private endSoon(): void {
    this.rest ??= setTimeout(() => this.endEarly(), REST_MS);
  }

  private endEarly(): void {
    if (this.over || this.halting !== undefined || this.endingEarly !== undefined) return;
    this.endingEarly = this.dropRest();
  }

  private async dropRest(): Promise<void> {
    const { session, flight = Promise.resolve() } = this;
    this.dropping = true;
    this.queue.end();
    session.resume();
    this.stopping = session.requestCancel();
    await forAtMost(SETTLE_MS, flight);
    if (!this.over) session.destroy();
    await flight;
  }

  /** Stops what runs, step by step. Answers whether it was stopped, and not at its end already. */
  private halt(): Promise<boolean> {
    this.halting ??= this.stopSteps();
    return this.halting;
  }

  private async stopSteps(): Promise<boolean> {
    const { session, sessions, flight = Promise.resolve() } = this;
    const { pid } = session;
    this.dropping = true;
    session.resume();
    const cancel = session.requestCancel();
    this.stopping = cancel;
    await Promise.race([cancel, flight]);
    await forAtMost(CANCELLED_MS, flight);
    if (!this.over && pid !== undefined) {
      const both = Promise.all([cancel, sessions.aside(`CANCEL ${pid}`)]);
      this.stopping = both.then((over) => !over.includes(false));
      await forAtMost(SETTLE_MS, flight);
    }
    if (!this.over) {
      session.destroy();
      if (pid !== undefined) sessions.behind(sessions.aside(`SELECT pg_terminate_backend(${pid})`).then(() => {}));
    }
    await flight;
    return this.failure !== undefined && !(this.failure instanceof ConnectionLostError);
  }

  /** The result, whose rows may still be coming. `told` is how many warnings are answered beside it. */
  private source(facts: StatementFacts, told: number): ResultSource {
    const { columns } = this;
    const rowCount = this.over ? rowCountOf(this.tag) : undefined;
    if (columns.length === 0) return rowsSource([], [], rowCount);
    const names = uniqueFieldNames(columns.map(({ name }) => name));
    const described = columns.map(({ type }, index): Column => ({ name: names[index] as string, type }));
    return readerSource(
      described,
      {
        read: async () => {
          try {
            return await this.queue.read();
          } catch (error) {
            throw toThrown(error);
          }
        },
        close: () => this.close(facts, told),
      },
      rowCount === undefined ? {} : { rowCount },
    );
  }

  private async close(facts: StatementFacts, told: number): Promise<SourceEnd> {
    if (!this.over) {
      this.dropping = true;
      // A statement that writes runs to its end, however few of its rows are read.
      if (facts.paged || facts.reads) this.endSoon();
    }
    try {
      await this.queue.discard();
    } catch (error) {
      throw toThrown(error);
    }
    await this.flight;
    const rowCount = rowCountOf(this.tag);
    return { warnings: this.warnings.slice(told), ...(rowCount === undefined ? {} : { rowCount }) };
  }
}

/** How many rows a statement changed, where the server's word on its end says it. */
export function rowCountOf(tag: string | undefined): number | undefined {
  const words = tag?.split(" ") ?? [];
  const last = words.at(-1) ?? "";
  return words.length > 1 && words[0] !== "SELECT" && /^\d{1,15}$/.test(last) ? Number(last) : undefined;
}
