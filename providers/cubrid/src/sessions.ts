/**
 * The connections of one handle: one for the tree, the panels and health, one for each scope Studio runs statements in,
 * and one for its transaction. Session variables, settings and prepared statements of one so never reach another.
 *
 * A broker that is full takes over connections that do nothing, and a process of it that has grown ends its connection
 * between two transactions. A read of the catalog is then sent once more on a new one. A statement is prepared once more
 * on a new one where its scope had only read on the old one, and is refused once where it had done anything else. One
 * that was told to run is never sent again.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { CubridEndpoint } from "./connection-options";
import { CONNECTION_ENDED, connectionError, ConnectionLostError, CubridError, stopped, stoppedUnsent } from "./errors";
import { unlessStopped } from "./pause";
import { Session } from "./session";

/** The most connections that run statements at once, a transaction's among them. */
export const MAX_STATEMENT_SESSIONS = 4;
/** How long a statement waits for one of them. */
export const SESSION_WAIT_MS = 10_000;

const SETTINGS_STOPPED =
  "The connection was closed because a statement of this run did not stop: its session variables, its settings and the number LAST_INSERT_ID answers are gone.";
const SETTINGS_LOST =
  "The server closed the connection of this run: its session variables, its settings, its open results and the number LAST_INSERT_ID answers are gone.";

/**
 * Who ends the transaction a statement runs in: the server commits it by itself, it is rolled back once no result of
 * its connection is open, or somebody else ends it.
 */
export type Ending = "commit" | "rollback" | "elsewhere";

/** A connection lent to one statement. */
export interface Lease {
  readonly session: Session;
  readonly ending: Ending;
  /** Whether only what the server calls a query may run on it. */
  readonly readsOnly: boolean;
  /** Why a statement may not be sent on it any more, or undefined while it may. */
  loss(): CubridError | undefined;
  /** A new connection in the place of this one, which is lost and was given back; absent where it cannot be replaced. */
  readonly again?: (signal: AbortSignal) => Promise<Lease>;
  /** Gives it back. */
  release(): void;
}

/** A connection that runs statements, and whether its place was given back. */
interface Held {
  readonly session: Session;
  free(): void;
}

interface Scope {
  readonly opening: Promise<Held>;
  /** The signal of the statement that opened it. */
  readonly signal: AbortSignal;
}

export class Sessions {
  private readonly scopes = new Map<string, Scope>();
  private left = MAX_STATEMENT_SESSIONS;
  private readonly waiting = new Set<() => void>();
  /** The connections that are open for statements, and the ends that nobody waits for but `close`. */
  private readonly open = new Set<Session>();
  private readonly endings = new Set<Promise<void>>();
  private catalogTurn: Promise<unknown> = Promise.resolve();
  private readonly ended = new AbortController();

  constructor(
    private readonly endpoint: CubridEndpoint,
    private readonly egress: SocketEgress | undefined,
    private catalogSession: Session,
    private readonly readOnly: boolean,
  ) {}

  private get running(): Pick<Lease, "ending" | "readsOnly"> {
    return { ending: this.readOnly ? "rollback" : "commit", readsOnly: this.readOnly };
  }

  /** Runs `read` on the catalog's connection, one read after another, and once more where the connection was gone. */
  async catalog<T>(caller: AbortSignal, read: (session: Session, signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([caller, this.ended.signal]);
    const before = this.catalogTurn;
    const done = Promise.withResolvers<void>();
    this.catalogTurn = before.then(() => done.promise);
    try {
      await unlessStopped(before, signal);
      try {
        return await read(await this.liveCatalog(signal), signal);
      } catch (error) {
        if (signal.aborted || !(error instanceof ConnectionLostError)) throw error;
        return await read(await this.liveCatalog(signal), signal);
      }
    } finally {
      done.resolve();
    }
  }

  private async liveCatalog(signal: AbortSignal): Promise<Session> {
    if (!this.catalogSession.usable) {
      this.catalogSession = await this.opened(signal);
    }
    return this.catalogSession;
  }

  /** A new connection. One that is open only after `close` was called would be nobody's, so it is closed here. */
  private async opened(signal: AbortSignal): Promise<Session> {
    const session = await Session.open(this.endpoint, this.egress, signal);
    if (!signal.aborted) return session;
    session.close();
    throw stopped(signal);
  }

  /** The connection of `scope`, opened at its first statement, or one for a single statement where there is none. */
  async forStatement(scope: string | undefined, signal: AbortSignal): Promise<Lease> {
    if (scope === undefined) {
      const held = await this.take(signal);
      return {
        session: held.session,
        ...this.running,
        loss: () => undefined,
        again: (each) => this.forStatement(undefined, each),
        release: () => this.end(held),
      };
    }
    const entry = this.scopes.get(scope) ?? this.openScope(scope, signal);
    let held: Held;
    try {
      held = await unlessStopped(entry.opening, signal, stoppedUnsent);
    } catch (error) {
      // The statement that opened it was stopped, and this one was not.
      if (entry.signal.aborted && !signal.aborted && !this.ended.signal.aborted)
        return this.forStatement(scope, signal);
      throw error;
    }
    return {
      session: held.session,
      ...this.running,
      loss: () => (held.session.usable ? undefined : this.gone(scope, entry, held.session)),
      again: (each) => {
        this.forget(scope, entry);
        return this.forStatement(scope, each);
      },
      release: () => {
        if (!held.session.usable) this.end(held);
      },
    };
  }

  private openScope(scope: string, signal: AbortSignal): Scope {
    const entry: Scope = { opening: this.take(signal), signal };
    this.scopes.set(scope, entry);
    // The statement that waits for it is told why it failed; the next one tries again.
    entry.opening.catch(() => this.forget(scope, entry));
    return entry;
  }

  private forget(scope: string, entry: Scope): void {
    if (this.scopes.get(scope) === entry) this.scopes.delete(scope);
  }

  /** Why a statement of `scope` does not run: its connection is gone. The next one opens a new connection. */
  private gone(scope: string, entry: Scope, session: Session): CubridError {
    this.forget(scope, entry);
    const why = session.closedByStop ? SETTINGS_STOPPED : SETTINGS_LOST;
    return new CubridError("refused-before-send", `${why} Run the statement again to go on without them.`);
  }

  /** A connection for a transaction or a plan, whose caller ends what runs on it. */
  async forTransaction(signal: AbortSignal): Promise<Lease> {
    const held = await this.take(signal);
    return {
      session: held.session,
      ending: "elsewhere",
      readsOnly: this.readOnly,
      loss: () => undefined,
      release: () => this.end(held),
    };
  }

  async endScope(scope: string): Promise<void> {
    const entry = this.scopes.get(scope);
    if (entry === undefined) return;
    this.scopes.delete(scope);
    // A connection that failed to open has told so the statement that asked for it.
    const held = await entry.opening.catch(() => undefined);
    if (held !== undefined) this.end(held);
  }

  /** Ends every connection and waits for their ends, each of which is bounded. */
  async close(): Promise<void> {
    this.ended.abort(connectionError(CONNECTION_ENDED));
    this.scopes.clear();
    const ends = [this.catalogSession, ...this.open].map((session) => session.leave());
    await Promise.all([...ends, ...this.endings]);
  }

  /** Ends a connection with nobody waiting for it. */
  private end({ session, free }: Held): void {
    const ending = session.leave().finally(() => {
      this.endings.delete(ending);
      free();
    });
    this.endings.add(ending);
  }

  private async take(caller: AbortSignal): Promise<Held> {
    const signal = AbortSignal.any([caller, this.ended.signal]);
    const until = performance.now() + SESSION_WAIT_MS;
    while (this.left === 0) {
      // oxlint-disable-next-line no-await-in-loop -- each turn waits for one connection to be given back.
      await this.room(until - performance.now(), signal);
    }
    this.left -= 1;
    let session: Session | undefined;
    let taken = true;
    const free = (): void => {
      if (session !== undefined) this.open.delete(session);
      if (!taken) return;
      taken = false;
      this.left += 1;
      const [next] = this.waiting;
      next?.();
    };
    try {
      session = await this.opened(signal);
      this.open.add(session);
      return { session, free };
    } catch (error) {
      free();
      throw signal.aborted ? stoppedUnsent(signal) : error;
    }
  }

  /** Waits until a connection is given back. @throws {CubridError} Where none is in `ms`. */
  private async room(ms: number, signal: AbortSignal): Promise<void> {
    const given = Promise.withResolvers<void>();
    const wake = (): void => {
      this.waiting.delete(wake);
      given.resolve();
    };
    const timer = setTimeout(() => {
      given.reject(
        new CubridError(
          "pool-exhausted",
          `All ${MAX_STATEMENT_SESSIONS} sessions of this connection are running statements. Wait for one to end, or cancel it.`,
        ),
      );
    }, ms);
    this.waiting.add(wake);
    try {
      await unlessStopped(given.promise, signal, stoppedUnsent);
    } finally {
      clearTimeout(timer);
      this.waiting.delete(wake);
    }
  }
}
