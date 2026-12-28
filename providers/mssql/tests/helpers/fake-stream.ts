/**
 * What an `mssql` request does in stream mode, for the package's fake drivers, whose requests answer a statement with
 * a result of their own and speak no protocol. The session reads a caller's statement row by row, as the real driver
 * hands its rows over, so a fake request hands the answer it would otherwise give whole over in the same steps: it
 * waits while it is paused, and a cancel ends it.
 */
import { EventEmitter } from "node:events";

/** The answer of a fake request in array row mode, as `mssql` gives it whole. */
interface FakeResult {
  readonly recordset?: unknown;
  readonly recordsets?: readonly unknown[];
  readonly rowsAffected?: readonly number[];
  /** The error the server sends behind these results, where a test has one. */
  readonly failsAfter?: Error;
}

/** What `mssql` calls once a statement ended, with nothing but the counts in stream mode. */
export type FakeCallback = (error: unknown, result: { readonly rowsAffected?: readonly number[] }) => void;

/** The failure `mssql` ends a cancelled request with. */
export function cancelled(): Error {
  return Object.assign(new Error("Canceled."), { name: "RequestError", code: "ECANCEL" });
}

/** A fake driver's request, which answers whole or, where a callback asks for its end, in stream mode. */
export class StreamingRequest extends EventEmitter {
  stream: boolean | null = null;
  /** Set by the session per request; `null` is the driver's "take the pool's setting", which is object mode here. */
  arrayRowMode: boolean | null = null;
  /** Settles once the request may go on; undefined while it is not paused. */
  private paused: Promise<void> | undefined;
  private goOn: () => void = () => {};
  private isCancelled = false;

  pause(): void {
    this.paused = new Promise((resolve) => {
      this.goOn = resolve;
    });
  }

  resume(): void {
    this.paused = undefined;
    this.goOn();
  }

  /** Ends an answer being handed over; the real driver resumes a paused request to cancel it. */
  protected cancelStream(): void {
    this.isCancelled = true;
    this.resume();
  }

  /** What a fake does once its answer is over, as the real driver gives its connection back before it says so. */
  protected ended(): void {}

  protected answered(answer: Promise<unknown>, callback?: FakeCallback): Promise<unknown> | undefined {
    if (callback === undefined) return answer.finally(() => this.ended());
    void this.handOver(answer as Promise<FakeResult>, callback);
    return undefined;
  }

  /** Emits the answer's steps and ends with `callback`: a failure is an `error` event, and the callback has none. */
  private async handOver(answer: Promise<FakeResult>, callback: FakeCallback): Promise<void> {
    let rowsAffected: readonly number[] | undefined = [];
    try {
      const result = await answer;
      const sets = result.recordsets ?? (result.recordset === undefined ? [] : [result.recordset]);
      for (const set of sets as (readonly unknown[] & { readonly columns?: unknown })[]) {
        this.emit("recordset", set.columns);
        for (const row of set) {
          this.emit("row", row);
          // oxlint-disable-next-line no-await-in-loop -- the rows are handed over in turn.
          if (this.paused !== undefined) await this.paused;
          if (this.isCancelled) throw cancelled();
        }
      }
      if (result.failsAfter !== undefined) throw result.failsAfter;
      rowsAffected = result.rowsAffected;
    } catch (error) {
      this.emit("error", error);
    }
    this.ended();
    callback(null, { rowsAffected });
  }
}
