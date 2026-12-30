/**
 * The transaction of a connection, on a connection of its own where the server commits nothing by itself.
 *
 * CREATE, ALTER, DROP, GRANT and TRUNCATE are inside it as every other statement is. The server starts another
 * transaction with the next statement without a word once one has ended, by a deadlock or by a COMMIT among the
 * statements: so a statement behind the end is refused here instead of being sent into a transaction nobody asked for.
 * It is asked again when the statement's turn has come, since what stood before it may have been the end.
 */
import type { TransactionAnswer, TransactionRequest } from "@libredb/provider-sdk/calls";
import type { SessionState } from "@libredb/provider-sdk/errors";
import { CubridError } from "./errors";
import { CODE } from "./server-failure";
import type { Session } from "./session";
import type { Lease, Sessions } from "./sessions";

const lost = (message: string): CubridError => new CubridError("transaction-lost", message);

const NONE_OPEN = "No transaction is open on this connection. Begin one first.";
const ENDED = "This transaction has ended. Begin again.";
const COMMIT_UNKNOWN = "The commit may or may not have taken effect.";
const ROLLED_BACK = "The connection of this transaction was closed instead, and CUBRID rolls it back.";
const CLOSED = "The connection of this transaction was closed, and CUBRID rolls it back. Begin again.";

/** Why the transaction on `session` takes no more statements, or undefined while it does. */
function lossOf(session: Session): CubridError | undefined {
  if (session.rolledBackBy !== undefined) {
    const why = session.rolledBackBy === CODE.deadlock ? "to end a deadlock" : `behind error ${session.rolledBackBy}`;
    return lost(`CUBRID rolled this transaction back ${why}. Begin again.`);
  }
  if (session.transactionEnded) return lost(ENDED);
  return session.usable ? undefined : lost(CLOSED);
}

/** What a request in the transaction on `session` asks at its turn. @throws {CubridError} Where the transaction is gone. */
function readyOn(session: Session): () => void {
  return () => {
    const loss = lossOf(session);
    if (loss !== undefined) throw loss;
  };
}

/** The words of the server without a full stop, with one. */
const closed = (words: string): string => (/[.!?]$/.test(words) ? words : `${words}.`);

/** `error` with what became of the transaction behind its words. */
const failedAs = (error: unknown, became: string): unknown =>
  error instanceof CubridError && error.kind !== "transaction-lost"
    ? new CubridError(error.kind, `${closed(error.message)} ${became}`)
    : error;

export class Transaction {
  private lease: Lease | undefined;
  private beginning = false;
  /** Why the last transaction is gone, where nobody asked for its end. */
  private loss: string | undefined;

  constructor(private readonly sessions: Sessions) {}

  async run({ action }: TransactionRequest, signal: AbortSignal): Promise<TransactionAnswer> {
    if (action === "begin") return this.begin(signal);
    if (action === "state") return { sessionState: this.state };
    return this.finish(action, signal);
  }

  private async begin(signal: AbortSignal): Promise<TransactionAnswer> {
    if (this.beginning || this.state === "in-transaction") {
      throw new CubridError("query", "A transaction is open on this connection already.");
    }
    this.beginning = true;
    try {
      this.leave();
      this.loss = undefined;
      // The server begins one with the first statement by itself, so there is nothing to send.
      this.lease = await this.sessions.forTransaction(signal);
      return { sessionState: "in-transaction", stateReported: true };
    } finally {
      this.beginning = false;
    }
  }

  private async finish(action: "commit" | "rollback", signal: AbortSignal): Promise<TransactionAnswer> {
    const { lease } = this;
    if (lease === undefined || this.state !== "in-transaction") {
      const refusal = this.refusal();
      this.leave();
      if (action === "commit") throw refusal;
      return { sessionState: "not-in-transaction" };
    }
    const { session, readsOnly } = lease;
    const commits = action === "commit";
    const goOn = readyOn(session);
    let sent = false;
    const ready = (): void => {
      goOn();
      sent = true;
    };
    try {
      // What a function behind a view wrote on a read-only connection is not kept.
      await session.end(commits && !readsOnly, { signal, ready });
    } catch (error) {
      const { usable } = session;
      // A commit that was stopped while it waited was never asked for.
      if (commits && !sent && usable && signal.aborted) throw error;
      const isOver = !sent && usable && lossOf(session) !== undefined;
      this.over(session);
      // What stood before the rollback ended the transaction, so there is nothing left to roll back.
      if (!commits && isOver) return { sessionState: "not-in-transaction" };
      if (commits) throw sent && !usable ? failedAs(error, COMMIT_UNKNOWN) : error;
      throw failedAs(error, ROLLED_BACK);
    }
    this.over(session);
    return { sessionState: "not-in-transaction" };
  }

  /** Gives back the connection whose transaction was ended, and says so to the statements that wait on it. */
  private over(session: Session): void {
    session.transactionEnded = true;
    this.leave();
  }

  get state(): SessionState {
    const { lease } = this;
    return lease !== undefined && lossOf(lease.session) === undefined ? "in-transaction" : "not-in-transaction";
  }

  /** The transaction's connection for one statement. @throws {CubridError} Where the transaction is gone. */
  borrow(): Lease {
    const { lease } = this;
    if (lease === undefined || this.state !== "in-transaction") {
      const refusal = this.refusal();
      this.leave();
      throw refusal;
    }
    return {
      ...lease,
      loss: () => lossOf(lease.session),
      release: () => {
        if (this.lease === lease && this.state !== "in-transaction") {
          this.loss = this.refusal().message;
          this.leave();
        }
      },
    };
  }

  private refusal(): CubridError {
    const loss = this.lease === undefined ? undefined : lossOf(this.lease.session);
    return loss ?? lost(this.loss ?? NONE_OPEN);
  }

  /** Gives the connection back, which rolls back what is open on it. */
  leave(): void {
    const { lease } = this;
    this.lease = undefined;
    lease?.release();
  }
}
