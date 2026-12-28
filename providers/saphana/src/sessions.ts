/**
 * The connections of one handle: one for the tree, the panels and health, one for each scope Studio runs statements in,
 * and one for its transaction. `SET`, `SET SCHEMA` and local temporary tables of one so never reach another.
 *
 * A statement is never sent twice. A read of the catalog is sent once more where its connection was gone. A statement
 * of a scope whose connection was gone is refused once instead of being sent to a new one, where it would run without
 * the settings the scope made, in another schema for example.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { HanaEndpoint } from "./connection-options";
import {
  CONNECTION_ENDED,
  connectionError,
  ConnectionLostError,
  HanaError,
  refusedBeforeSend,
  stopped,
  stoppedUnsent,
} from "./errors";
import { unlessStopped } from "./pause";
import { Session } from "./session";

/** The most connections that run statements at once, a transaction's among them. */
export const MAX_STATEMENT_SESSIONS = 4;
/** How long a statement waits for one of them. */
export const SESSION_WAIT_MS = 10_000;

const SETTINGS_STOPPED =
  "The connection was closed because a statement of this run was cancelled or ran out of time: SET and temporary tables of this run are gone.";
const SETTINGS_LOST = "The connection to the server was lost: SET and temporary tables of this run are gone.";

/** A connection lent to one statement. */
export interface Lease {
  readonly session: Session;
  /** Whether the server commits by itself after the statement. */
  readonly commits: boolean;
  /** Asked at a request's turn. @throws {HanaError} Where the statement may not be sent on it any more. */
  ready(): void;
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

/** Nothing stands before the statements of a connection that nobody shares. */
const ready = (): void => {};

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
    private readonly endpoint: HanaEndpoint,
    private readonly egress: SocketEgress | undefined,
    private catalogSession: Session,
    private readonly readOnly: boolean,
  ) {}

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
      this.catalogSession = await this.opened(signal, true);
    }
    return this.catalogSession;
  }

  /** A new connection. One that is open only after `close` was called would be nobody's, so it is closed here. */
  private async opened(signal: AbortSignal, readOnly: boolean): Promise<Session> {
    const session = await Session.open(this.endpoint, this.egress, signal, readOnly);
    if (!signal.aborted) return session;
    session.close();
    throw stopped(signal);
  }

  /** The connection of `scope`, opened at its first statement, or one for a single statement where there is none. */
  async forStatement(scope: string | undefined, signal: AbortSignal): Promise<Lease> {
    if (scope === undefined) {
      const held = await this.take(signal);
      return { session: held.session, commits: true, ready, release: () => this.end(held) };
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
      commits: true,
      ready: () => {
        if (!held.session.usable) throw this.gone(scope, entry, held.session);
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

  /** Why a statement of `scope` is not sent: its connection is gone. The next one opens a new connection. */
  private gone(scope: string, entry: Scope, session: Session): HanaError {
    this.forget(scope, entry);
    const why = session.closedByStop ? SETTINGS_STOPPED : SETTINGS_LOST;
    return refusedBeforeSend(`${why} Run the statement again to go on without them.`);
  }

  /** A connection for a transaction or for a statement and its plan, whose caller says when the server commits. */
  async forTransaction(signal: AbortSignal): Promise<Lease> {
    const held = await this.take(signal);
    return { session: held.session, commits: false, ready, release: () => this.end(held) };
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
      session = await this.opened(signal, this.readOnly);
      this.open.add(session);
      return { session, free };
    } catch (error) {
      free();
      throw signal.aborted ? stoppedUnsent(signal) : error;
    }
  }

  /** Waits until a connection is given back. @throws {HanaError} Where none is in `ms`. */
  private async room(ms: number, signal: AbortSignal): Promise<void> {
    const given = Promise.withResolvers<void>();
    const wake = (): void => {
      this.waiting.delete(wake);
      given.resolve();
    };
    const timer = setTimeout(() => {
      given.reject(
        new HanaError(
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
