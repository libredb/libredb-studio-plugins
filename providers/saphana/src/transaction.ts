/**
 * The transaction of a connection, on a connection of its own where the server commits nothing by itself.
 *
 * `SET TRANSACTION AUTOCOMMIT DDL OFF` puts CREATE, ALTER and DROP inside it, so a rollback takes them back too. The
 * server says when a transaction ended, whoever ended it, and starts another with the next statement without a word:
 * so a statement behind the end is refused here instead of being sent into a transaction nobody asked for.
 */
import type { TransactionAnswer, TransactionRequest } from "@libredb/provider-sdk/calls";
import type { SessionState } from "@libredb/provider-sdk/errors";
import { MESSAGE } from "./codec";
import { connectionError, ConnectionLostError, HanaError, LOST_AT_COMMIT } from "./errors";
import { statementRequest } from "./session";
import type { Lease, Sessions } from "./sessions";

const lost = (message: string): HanaError => new HanaError("transaction-lost", message);

const NONE_OPEN = "No transaction is open on this connection. Begin one first.";
const CLOSED = "The connection of this transaction was closed, and SAP HANA rolled it back. Begin again.";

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
        lease.release(signal.aborted);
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
    try {
      await lease.session.ask({ type: MESSAGE[action], parts: [] }, signal, { commits: false });
    } catch (error) {
      throw action === "commit" && error instanceof ConnectionLostError ? connectionError(LOST_AT_COMMIT) : error;
    } finally {
      this.leave();
    }
    return { sessionState: "not-in-transaction" };
  }

  get state(): SessionState {
    const { lease } = this;
    return lease !== undefined && lease.session.usable && !lease.session.transactionEnded
      ? "in-transaction"
      : "not-in-transaction";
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
      release: (stopped) => {
        if (stopped) lease.session.close();
        if (this.lease === lease && this.state !== "in-transaction") {
          this.loss = this.refusal().message;
          this.leave();
        }
      },
    };
  }

  private refusal(): HanaError {
    const session = this.lease?.session;
    if (session === undefined) return lost(this.loss ?? NONE_OPEN);
    if (session.rolledBackBy !== undefined) {
      return lost(`SAP HANA rolled this transaction back: ${session.rolledBackBy}. Begin again.`);
    }
    return lost(session.usable ? "This transaction ended with a statement in it. Begin again." : CLOSED);
  }

  /** Gives the connection back, which rolls back what is open on it. */
  leave(): void {
    const { lease } = this;
    this.lease = undefined;
    lease?.release(false);
  }
}
