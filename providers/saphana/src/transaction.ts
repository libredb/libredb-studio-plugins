/**
 * The transaction of a connection, on a connection of its own where the server commits nothing by itself.
 *
 * `SET TRANSACTION AUTOCOMMIT DDL OFF` puts CREATE, ALTER and DROP inside it, so a rollback takes them back too. The
 * server says when a transaction ended, whoever ended it, and starts another with the next statement without a word:
 * so a statement behind the end is refused here instead of being sent into a transaction nobody asked for. It is asked
 * again when the statement's turn has come, since what stood before it may have been the end.
 */
import type { TransactionAnswer, TransactionRequest } from "@libredb/provider-sdk/calls";
import type { SessionState } from "@libredb/provider-sdk/errors";
import { MESSAGE } from "./codec";
import { COMMIT_UNKNOWN, connectionError, ConnectionLostError, HanaError, LOST_AT_COMMIT } from "./errors";
import { type Reply, type Session, statementRequest } from "./session";
import type { Lease, Sessions } from "./sessions";

const lost = (message: string): HanaError => new HanaError("transaction-lost", message);

const NONE_OPEN = "No transaction is open on this connection. Begin one first.";
const ENDED = "This transaction has ended. Begin again.";
const CLOSED = "The connection of this transaction was closed, and SAP HANA rolled it back. Begin again.";
const CLOSED_AT_ROLLBACK =
  "The connection of this transaction was closed before the rollback was sent, and SAP HANA rolled it back. Begin again.";
const ROLLED_BACK_AT_COMMIT = "SAP HANA rolled this transaction back instead of committing it. Begin again.";

/** Why the transaction on `session` takes no more statements, or undefined while it does. */
function lossOf(session: Session): HanaError | undefined {
  if (session.rolledBackBy !== undefined) {
    return lost(`SAP HANA rolled this transaction back: ${session.rolledBackBy}. Begin again.`);
  }
  if (session.transactionEnded) return lost(ENDED);
  return session.usable ? undefined : lost(CLOSED);
}

/** What a request in the transaction on `session` asks at its turn. @throws {HanaError} Where the transaction is gone. */
function readyOn(session: Session): () => void {
  return () => {
    const loss = lossOf(session);
    if (loss !== undefined) throw loss;
  };
}

/** What a commit that went out without an answer failed with: nobody can say what it did. */
function commitFailure(error: unknown): unknown {
  if (error instanceof ConnectionLostError) return connectionError(LOST_AT_COMMIT);
  return error instanceof HanaError && error.kind !== "transaction-lost"
    ? new HanaError(error.kind, `${error.message} ${COMMIT_UNKNOWN}`)
    : error;
}

/** What a rollback that was stopped before it was sent failed with, and that its end came all the same. */
function unsentRollback(error: unknown): unknown {
  return error instanceof HanaError && error.kind !== "transaction-lost"
    ? new HanaError(
        error.kind,
        `${error.message} The connection of this transaction was closed instead, and SAP HANA rolls it back.`,
      )
    : error;
}

export class Transaction {
  private lease: Lease | undefined;
  private beginning = false;
  /** Why the last transaction is gone, where nobody asked for its end. */
  private loss: string | undefined;

  constructor(
    private readonly sessions: Sessions,
    private readonly readOnly: boolean,
  ) {}

  async run({ action }: TransactionRequest, signal: AbortSignal): Promise<TransactionAnswer> {
    if (action === "begin") return this.begin(signal);
    if (action === "state") return { sessionState: this.state };
    return this.finish(action, signal);
  }

  private async begin(signal: AbortSignal): Promise<TransactionAnswer> {
    if (this.beginning || this.state === "in-transaction") {
      throw new HanaError("query", "A transaction is open on this connection already.");
    }
    this.beginning = true;
    try {
      this.leave();
      this.loss = undefined;
      const lease = await this.sessions.forTransaction(signal);
      try {
        // Nothing can write on a read-only connection, and the server takes the setting there for a write.
        if (!this.readOnly) {
          await lease.session.ask(statementRequest("SET TRANSACTION AUTOCOMMIT DDL OFF"), signal, { commits: false });
          lease.session.transactionEnded = false;
        }
      } catch (error) {
        lease.release();
        throw error;
      }
      this.lease = lease;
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
    const { session } = lease;
    const commits = action === "commit";
    const goOn = readyOn(session);
    let sent = false;
    const ready = (): void => {
      if (commits || session.transactionEnded) goOn();
      else if (!session.usable) throw lost(CLOSED_AT_ROLLBACK);
      sent = true;
    };
    let reply: Reply;
    try {
      reply = await session.ask({ type: MESSAGE[action], parts: [] }, signal, { commits: false, ready });
    } catch (error) {
      const { usable } = session;
      // A commit that was stopped while it waited was never asked for. A rollback comes with the end of the connection.
      if (commits && usable && signal.aborted) throw error;
      this.leave();
      // What stood before the rollback ended the transaction, so there is nothing left to roll back.
      if (!commits && !sent && session.transactionEnded) return { sessionState: "not-in-transaction" };
      if (commits) throw sent && !usable ? commitFailure(error) : error;
      throw !sent && signal.aborted ? unsentRollback(error) : error;
    }
    this.leave();
    if (commits && reply.rolledBack) throw lost(ROLLED_BACK_AT_COMMIT);
    return { sessionState: "not-in-transaction" };
  }

  get state(): SessionState {
    const { lease } = this;
    return lease !== undefined && lossOf(lease.session) === undefined ? "in-transaction" : "not-in-transaction";
  }

  /** The transaction's connection for one statement. @throws {HanaError} Where the transaction is gone. */
  borrow(): Lease {
    const { lease } = this;
    if (lease === undefined || this.state !== "in-transaction") {
      const refusal = this.refusal();
      this.leave();
      throw refusal;
    }
    return {
      session: lease.session,
      commits: false,
      ready: readyOn(lease.session),
      release: () => {
        if (this.lease === lease && this.state !== "in-transaction") {
          this.loss = this.refusal().message;
          this.leave();
        }
      },
    };
  }

  private refusal(): HanaError {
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
