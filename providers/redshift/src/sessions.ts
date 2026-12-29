/**
 * The connections of one handle: one for the tree, the panels and health, and one for each scope Studio runs statements
 * in. `SET`, temporary tables and an open transaction of one so never reach another.
 *
 * A statement is never sent twice. A read of the catalog is sent once more where its connection was gone. A statement
 * of a scope whose connection was gone is refused once instead of being sent to a new one, where it would run without
 * the settings and outside the transaction of the scope.
 *
 * A sign-in the server refused is not tried again for the next statement either: the server locks a user after a few.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { RedshiftEndpoint } from "./connection-options";
import {
  CONNECTION_ENDED,
  connectionError,
  MalformedError,
  RedshiftError,
  refusedBeforeSend,
  stopped,
  stoppedUnsent,
} from "./errors";
import { unlessStopped } from "./pause";
import { Session } from "./session";
import { Turns } from "./turns";

/** The most connections that run statements at once. */
export const MAX_STATEMENT_SESSIONS = 4;
/** How long a statement waits for one of them. */
export const SESSION_WAIT_MS = 10_000;
/** How long a session that no statement changed is kept for the next scope. */
export const IDLE_SESSION_MS = 60_000;
/** How long the server has to answer a ROLLBACK, and a request to stop a statement. */
export const SETTLE_MS = 5_000;

const POOL_EXHAUSTED = "Four statements run on this connection already. Wait for one to end or cancel it.";
const SESSION_LOST =
  "The session of this run has ended: the server closed it, or Studio did after a row that was too large or a request the server did not answer in time. Run the statement again; SET, temporary tables and an open transaction of the old session are gone.";

/** A connection that runs statements. */
export interface Held {
  readonly session: Session;
  /** Whether no statement sent on it could have changed it. */
  unchanged: boolean;
}

/** A connection lent to one statement, whose turn on it has come. */
export interface Lease {
  readonly held: Held;
  /** Gives it back. */
  release(): void;
}

interface Scope {
  readonly opening: Promise<Held>;
  /** The signal of the statement that opened it. */
  readonly signal: AbortSignal;
}

/** Whether the session is as it was opened, for whoever comes next. */
function isFresh({ session, unchanged }: Held): boolean {
  return session.usable && unchanged && session.status === "I" && !session.worn;
}

export class Sessions {
  private readonly scopes = new Map<string, Scope>();
  private idle: { readonly held: Held; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  private left = MAX_STATEMENT_SESSIONS;
  private readonly waiting = new Set<() => void>();
  /** The connections that are open for statements, and the ends that nobody waits for but `close`. */
  private readonly open = new Set<Session>();
  private readonly endings = new Set<Promise<void>>();
  private readonly catalogTurns = new Turns();
  private readonly ended = new AbortController();
  /** Why the server refused the last sign-in. */
  private refusal: RedshiftError | undefined;

  constructor(
    private readonly endpoint: RedshiftEndpoint,
    private readonly egress: SocketEgress | undefined,
    private catalogSession: Session,
  ) {}

  /** Runs `read` on the catalog's connection, one read after another, and once more where the connection was gone. */
  async catalog<T>(caller: AbortSignal, read: (session: Session, signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([caller, this.ended.signal]);
    const done = await this.catalogTurns.take(signal);
    try {
      const before = await this.liveCatalog(signal);
      try {
        return await read(before, signal);
      } catch (error) {
        if (signal.aborted || before.usable || !isLoss(error)) throw error;
        return await read(await this.liveCatalog(signal), signal);
      }
    } finally {
      const { catalogSession: session } = this;
      // A read that was stopped may still run on the server.
      if (session.busy) this.behind(session.abandon());
      done();
    }
  }

  private async liveCatalog(signal: AbortSignal): Promise<Session> {
    if (!this.catalogSession.usable || this.catalogSession.busy) this.catalogSession = await this.opened(signal);
    return this.catalogSession;
  }

  /** A new connection. One that is open only after `close` was called would be nobody's, so it is closed here. */
  private async opened(signal: AbortSignal): Promise<Session> {
    if (this.refusal !== undefined) throw this.refusal;
    try {
      const session = await Session.open(this.endpoint, this.egress, signal);
      if (!signal.aborted) return session;
      this.behind(session.leave());
      throw stopped(signal);
    } catch (error) {
      if (error instanceof RedshiftError && error.kind === "authentication") this.refusal = error;
      throw error;
    }
  }

  /**
   * The connection of `scope`, opened at its first statement, or one for a single statement where there is none, once
   * the statements before it on that connection are over.
   */
  async forStatement(scope: string | undefined, signal: AbortSignal): Promise<Lease> {
    if (scope === undefined) {
      const held = await this.take(signal);
      return { held, release: () => this.giveBack(held) };
    }
    const entry = this.scopes.get(scope) ?? this.openScope(scope, signal);
    let held: Held;
    try {
      held = await unlessStopped(entry.opening, signal, stoppedUnsent);
    } catch (error) {
      // The statement that opened it was stopped, and this one was not.
      if (entry.signal.aborted && !signal.aborted && !this.ended.signal.aborted) {
        return this.forStatement(scope, signal);
      }
      throw error;
    }
    const done = await held.session.turns.take(signal);
    // Asked at its turn: the statement before it may have ended the connection, or the scope is over meanwhile.
    if (this.scopes.get(scope) !== entry) {
      done();
      if (this.ended.signal.aborted) throw stoppedUnsent(this.ended.signal);
      return this.forStatement(scope, signal);
    }
    if (!held.session.usable) {
      this.forget(scope, entry);
      this.giveBack(held);
      done();
      // Where nothing was changed on it, nothing is lost with it.
      if (held.unchanged && held.session.status === "I") return this.forStatement(scope, signal);
      throw refusedBeforeSend(SESSION_LOST);
    }
    const release = (): void => {
      // A connection that read much holds much memory. Where the scope changed nothing on it, the next one is as good.
      if (held.session.worn && held.unchanged && held.session.status === "I" && this.scopes.get(scope) === entry) {
        this.forget(scope, entry);
        this.giveBack(held);
      }
      done();
    };
    return { held, release };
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

  /** Ends a scope whose statements are over, and answers whether a transaction was open in it. */
  async endScope(scope: string): Promise<boolean> {
    const entry = this.scopes.get(scope);
    if (entry === undefined) return false;
    this.scopes.delete(scope);
    // A connection that failed to open has told so the statement that asked for it.
    const held = await entry.opening.catch(() => undefined);
    if (held === undefined) return false;
    // What a statement of the scope still tidies up behind its answer comes first.
    const done = await held.session.turns.take(new AbortController().signal);
    const open = held.session.status !== "I";
    if (open) await this.rollback(held.session);
    this.giveBack(held);
    done();
    return open;
  }

  /** Ends the transaction the session is in. Where the server does not say that it did, the connection is ended. */
  async rollback(session: Session): Promise<void> {
    if (!session.usable) return;
    try {
      const rolledBack = session.send([{ text: "ROLLBACK", described: false, limit: 0 }]);
      await unlessStopped(rolledBack, AbortSignal.timeout(SETTLE_MS));
    } catch {
      session.destroy();
    }
  }

  /**
   * Runs one of the package's own statements beside the ones of a scope, and does not fail. Answers whether it is over:
   * one that was sent and not answered can still do what it is for.
   */
  async aside(text: string): Promise<boolean> {
    const signal = AbortSignal.timeout(SETTLE_MS);
    let isOver = true;
    try {
      await this.catalog(signal, async (session) => {
        try {
          await unlessStopped(session.send([{ text, described: true, limit: 0 }]), signal);
        } finally {
          isOver &&= session.usable && !session.busy;
        }
      });
    } catch {
      // What it was for is looked at where it was asked for.
    }
    return isOver;
  }

  /** Ends every connection and waits for their ends, each of which is bounded. */
  async close(): Promise<void> {
    this.ended.abort(connectionError(CONNECTION_ENDED));
    this.scopes.clear();
    this.takeIdle();
    for (const session of [this.catalogSession, ...this.open]) this.behind(session.leave());
    while (this.endings.size > 0) {
      // oxlint-disable-next-line no-await-in-loop -- an ending can bring another, as a stopped read of the catalog does.
      await Promise.all(this.endings);
    }
  }

  /** Keeps `ending` for `close` to wait for. */
  behind(ending: Promise<void>): void {
    const kept = ending.finally(() => this.endings.delete(kept));
    this.endings.add(kept);
  }

  /** Takes a connection that no statement and no scope uses any more: it is kept for a while, or ended. */
  private giveBack(held: Held): void {
    if (isFresh(held) && this.idle === undefined && !this.ended.signal.aborted) {
      const timer = setTimeout(() => {
        if (this.takeIdle() !== undefined) this.end(held);
      }, IDLE_SESSION_MS);
      timer.unref();
      this.idle = { held, timer };
      this.wake();
      return;
    }
    this.end(held);
  }

  private takeIdle(): Held | undefined {
    const { idle } = this;
    this.idle = undefined;
    clearTimeout(idle?.timer);
    return idle?.held;
  }

  /** Ends a connection with nobody waiting for it. Its place is free once it is gone. */
  private end({ session }: Held): void {
    this.behind(
      session.leave().then(() => {
        this.open.delete(session);
        this.left += 1;
        this.wake();
      }),
    );
  }

  private wake(): void {
    const [next] = this.waiting;
    if (next === undefined) return;
    this.waiting.delete(next);
    next();
  }

  /** The connection that is kept, where it is still there, or a new one. */
  private async take(caller: AbortSignal): Promise<Held> {
    const signal = AbortSignal.any([caller, this.ended.signal]);
    const until = performance.now() + SESSION_WAIT_MS;
    for (;;) {
      if (signal.aborted) throw stoppedUnsent(signal);
      const kept = this.takeIdle();
      if (kept?.session.usable) return kept;
      if (kept !== undefined) this.end(kept);
      if (this.left > 0) break;
      // oxlint-disable-next-line no-await-in-loop -- each turn waits for one connection to be given back.
      await this.room(until - performance.now(), signal);
    }
    this.left -= 1;
    try {
      const session = await this.opened(signal);
      this.open.add(session);
      return { session, unchanged: true };
    } catch (error) {
      this.left += 1;
      this.wake();
      throw signal.aborted ? stoppedUnsent(signal) : error;
    }
  }

  /** Waits until a connection is given back. @throws {RedshiftError} Where none is in `ms`. */
  private async room(ms: number, signal: AbortSignal): Promise<void> {
    const given = Promise.withResolvers<void>();
    const wake = (): void => given.resolve();
    const timer = setTimeout(() => given.reject(new RedshiftError("pool-exhausted", POOL_EXHAUSTED)), ms);
    this.waiting.add(wake);
    try {
      await unlessStopped(given.promise, signal, stoppedUnsent);
    } catch (error) {
      // It may have been told of a place it does not take any more.
      this.waiting.delete(wake);
      this.wake();
      throw error;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(wake);
    }
  }
}

/** Whether `error` is the end of a connection, and not an answer that could not be read. */
function isLoss(error: unknown): boolean {
  return error instanceof RedshiftError && error.kind === "connection" && !(error instanceof MalformedError);
}
