/**
 * The sessions of one connection: one for the catalog, and one for each scope Studio runs statements in, so that `USE`,
 * `SET` and the temporary tables of one never reach another.
 *
 * A scope's session is kept for the next scope only where none of its statements could have changed it, because a new
 * session of Hive on Tez starts a new application. A statement is never sent twice; a read of the catalog is sent once
 * more where the server had ended its session.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { HiveEndpoint } from "./connection-options";
import { CONNECTION_ENDED, connectionError, ConnectionLostError, HiveError, SessionGoneError } from "./errors";
import { unlessStopped } from "./pause";
import { Session } from "./session";
import { getInfo, INFO, type OperationHandle } from "./thrift/messages";

/** The most sessions that run statements at once. */
export const MAX_STATEMENT_SESSIONS = 4;
/** How long a statement waits for one of them. */
export const SESSION_WAIT_MS = 10_000;
/** How long a session that no statement changed is kept for the next scope. */
export const IDLE_SESSION_MS = 60_000;
/** After how long a rest a session is asked whether it is still there. */
const REST_MS = 30_000;

/** A session that runs a scope's statements. */
export interface StatementSession {
  readonly session: Session;
  /** Whether no statement sent on it could have changed it. */
  unchanged: boolean;
}

/** The session of a scope, and what stops the statement that opens it. */
interface Scope {
  readonly opening: Promise<StatementSession>;
  readonly signal: AbortSignal;
}

export class Sessions {
  private readonly scopes = new Map<string, Scope>();
  private idle: { readonly session: Session; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  private left = MAX_STATEMENT_SESSIONS;
  private readonly waiting = new Set<() => void>();
  /** The ends of sessions that nobody waits for but `close`. */
  private readonly endings = new Set<Promise<void>>();
  private catalogTurn: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly endpoint: HiveEndpoint,
    private readonly egress: SocketEgress | undefined,
    private catalogSession: Session | undefined,
  ) {}

  /**
   * Runs `read` on the catalog's session, one read after another. A session the server ended is opened again and the
   * read sent once more.
   */
  async catalog<T>(signal: AbortSignal, read: (session: Session) => Promise<T>): Promise<T> {
    const before = this.catalogTurn;
    const done = Promise.withResolvers<void>();
    this.catalogTurn = before.then(() => done.promise);
    try {
      await unlessStopped(before, signal);
      try {
        return await read(await this.liveCatalog(signal));
      } catch (error) {
        if (signal.aborted || !(error instanceof SessionGoneError || error instanceof ConnectionLostError)) throw error;
        this.dropCatalog();
        return await read(await this.liveCatalog(signal));
      } finally {
        if (signal.aborted || this.catalogSession?.usable === false) this.dropCatalog();
      }
    } finally {
      done.resolve();
    }
  }

  private async liveCatalog(signal: AbortSignal): Promise<Session> {
    this.refuseClosed();
    const { catalogSession: held } = this;
    if (held !== undefined && (await this.isThere(held, signal))) return held;
    this.dropCatalog();
    this.catalogSession = await this.opened(signal);
    return this.catalogSession;
  }

  private dropCatalog(): void {
    const { catalogSession } = this;
    this.catalogSession = undefined;
    if (catalogSession !== undefined) this.end(catalogSession);
  }

  /** The session of `scope`, opened at its first statement, or one for a single statement where there is no scope. */
  async forStatement(scope: string | undefined, signal: AbortSignal): Promise<StatementSession> {
    this.refuseClosed();
    if (scope === undefined) return this.take(signal);
    const held = this.scopes.get(scope);
    if (held !== undefined) {
      let found: StatementSession;
      try {
        found = await unlessStopped(held.opening, signal);
      } catch (error) {
        // The statement that opened it was stopped, and this one was not.
        if (!held.signal.aborted || signal.aborted) throw error;
        this.leave(scope, held);
        return this.forStatement(scope, signal);
      }
      if (found.session.usable) return found;
      // Of the statements that find it so, one gives it back, and the others share what the next one opens.
      if (this.leave(scope, held)) this.release(found);
      // What the scope had set is gone, so its next statement would run under other settings than its user wrote.
      if (!found.unchanged) throw new SessionGoneError();
      return this.forStatement(scope, signal);
    }
    const own: Scope = { opening: this.take(signal), signal };
    this.scopes.set(scope, own);
    try {
      return await own.opening;
    } catch (error) {
      this.leave(scope, own);
      throw error;
    }
  }

  /** Whether `held` was still the session of `scope`, which now has none. */
  private leave(scope: string, held: Scope): boolean {
    return this.scopes.get(scope) === held && this.scopes.delete(scope);
  }

  /** Ends a scope: its session is kept for the next where nothing changed it, and ended otherwise. */
  async endScope(scope: string): Promise<void> {
    const held = this.scopes.get(scope);
    if (held === undefined) return;
    this.scopes.delete(scope);
    // A session that failed to open has told so the statement that asked for it.
    const found = await held.opening.catch(() => undefined);
    if (found !== undefined) this.release(found);
  }

  /** Gives back a session that no scope and no statement uses any more. */
  release({ session, unchanged }: StatementSession): void {
    if (session.usable && unchanged && this.idle === undefined && !this.closed) {
      const timer = setTimeout(() => this.endIdle(), IDLE_SESSION_MS);
      timer.unref();
      this.idle = { session, timer };
      this.wake();
      return;
    }
    this.end(session, undefined, () => this.free());
  }

  /** Ends `session`, `running` cancelled first, with nobody waiting for it. */
  end(session: Session, running?: OperationHandle, ended: () => void = () => {}): void {
    this.behind(session.end(running).finally(ended));
  }

  /** Keeps `ending` for `close` to wait for. */
  private behind(ending: Promise<void>): void {
    const kept = ending.finally(() => this.endings.delete(kept));
    this.endings.add(kept);
  }

  /** Ends every session and waits for their ends, each of which is bounded. */
  async close(): Promise<void> {
    this.closed = true;
    this.endIdle();
    this.dropCatalog();
    await Promise.all([...this.scopes.keys()].map((scope) => this.endScope(scope)));
    await Promise.all(this.endings);
  }

  private refuseClosed(): void {
    if (this.closed) throw connectionError(CONNECTION_ENDED);
  }

  private takeIdle(): Session | undefined {
    const { idle } = this;
    this.idle = undefined;
    clearTimeout(idle?.timer);
    return idle?.session;
  }

  private endIdle(): void {
    const session = this.takeIdle();
    if (session !== undefined) this.end(session, undefined, () => this.free());
  }

  private free(): void {
    this.left += 1;
    this.wake();
  }

  private wake(): void {
    const [next] = this.waiting;
    if (next === undefined) return;
    this.waiting.delete(next);
    next();
  }

  /** A session of its own for a scope or a statement: the kept one where it is there, else a new one. */
  private async take(signal: AbortSignal): Promise<StatementSession> {
    const until = performance.now() + SESSION_WAIT_MS;
    while (this.idle === undefined && this.left === 0) {
      // oxlint-disable-next-line no-await-in-loop -- each turn waits for one session to be given back.
      await this.room(until - performance.now(), signal);
    }
    const kept = this.takeIdle();
    if (kept === undefined) this.left -= 1;
    try {
      if (kept !== undefined && (await this.isThere(kept, signal))) return { session: kept, unchanged: true };
      if (kept !== undefined) this.end(kept);
      return { session: await this.opened(signal), unchanged: true };
    } catch (error) {
      if (kept !== undefined) this.end(kept);
      this.free();
      throw error;
    }
  }

  /** Waits until a session is given back. @throws {HiveError} Where none is in `ms`. */
  private async room(ms: number, signal: AbortSignal): Promise<void> {
    const given = Promise.withResolvers<void>();
    const wake = (): void => given.resolve();
    const timer = setTimeout(() => {
      given.reject(
        new HiveError(
          "pool-exhausted",
          `All ${MAX_STATEMENT_SESSIONS} sessions of this connection are running statements. Wait for one to end, or cancel it.`,
        ),
      );
    }, ms);
    this.waiting.add(wake);
    try {
      await unlessStopped(given.promise, signal);
    } finally {
      clearTimeout(timer);
      this.waiting.delete(wake);
    }
  }

  /** A new session, ended at once where the connection was closed while it opened. */
  private async opened(signal: AbortSignal): Promise<Session> {
    const session = await Session.open(this.endpoint, this.egress, signal, (ending) => this.behind(ending));
    if (!this.closed) return session;
    this.end(session);
    throw connectionError(CONNECTION_ENDED);
  }

  /** Whether the server still knows `session`, asked where it rested. */
  private async isThere(session: Session, signal: AbortSignal): Promise<boolean> {
    if (!session.usable) return false;
    if (performance.now() - session.lastAnswer < REST_MS) return true;
    try {
      await session.ask(getInfo(session.handle, INFO.version), signal);
      return true;
    } catch (error) {
      if (signal.aborted || !(error instanceof HiveError)) throw error;
      return false;
    }
  }
}
