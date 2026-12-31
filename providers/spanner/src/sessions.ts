/**
 * The sessions of one connection: four for statements and two for the package's own reads, made when they are needed,
 * given back after use and handed out last in, first out. Regular sessions, since deleting one is what ends the work
 * in it, and a multiplexed session cannot be deleted.
 */
import type { CallTime, SpannerClient } from "./client";
import { SpannerError } from "./errors";
import { CODE } from "./refusals";
import { within } from "./wait";

/** A session's name at the server. */
export interface Session {
  readonly name: string;
  usedAt: number;
}

export type SessionUse = "statement" | "own";

const SLOTS: Readonly<Record<SessionUse, number>> = Object.freeze({ statement: 4, own: 2 });
const OWN_TIME_MS = 30_000;
/** The server drops a session after about an hour without use. */
const MAX_IDLE_MS = 50 * 60_000;

const CLOSED = "The connection was closed.";
const NO_TIME = "No session was free within the time of this call.";

interface Waiter {
  readonly go: () => void;
}

export interface SessionsOptions {
  readonly client: SpannerClient;
  readonly databaseName: string;
  readonly role: string | undefined;
  readonly now?: () => number;
}

const never = new AbortController().signal;

export class Sessions {
  private readonly idle: Session[] = [];
  private readonly busy: Record<SessionUse, number> = { statement: 0, own: 0 };
  private readonly waiting: Record<SessionUse, Waiter[]> = { statement: [], own: [] };
  private readonly uses = new WeakMap<Session, SessionUse>();
  /** What still goes on at the server behind an answer: a session being made for nobody, or being deleted. */
  private readonly behind = new Set<Promise<unknown>>();
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: SessionsOptions) {
    this.now = options.now ?? Date.now;
  }

  /** A session of the caller's alone, until it is given back, dropped or forgotten. */
  async take(use: SessionUse, { deadline, signal }: CallTime): Promise<Session> {
    await this.slot(use, deadline, signal);
    let session = this.idle.pop();
    while (session !== undefined && this.now() - session.usedAt > MAX_IDLE_MS) {
      void this.deleteBehind(session);
      session = this.idle.pop();
    }
    if (session !== undefined) {
      this.uses.set(session, use);
      return session;
    }
    return this.make(use, deadline, signal);
  }

  /** Gives a session back in which nothing runs. */
  release(session: Session): void {
    const use = this.uses.get(session);
    if (use === undefined) return;
    this.uses.delete(session);
    session.usedAt = this.now();
    if (this.closed) void this.deleteBehind(session);
    else this.idle.push(session);
    this.free(use);
  }

  /** Deletes the session, which ends what runs in it; true once the server said that it is gone. */
  drop(session: Session): Promise<boolean> {
    this.forget(session);
    return this.deleteBehind(session);
  }

  /** Deletes the session once `work` in it is over, whatever became of it; nobody is given it before. */
  dropBehind(session: Session, work: Promise<unknown>): void {
    this.forget(session);
    void this.track(work.then(() => this.deleteBehind(session)));
  }

  /** Lets go of a session the server does not know any more. */
  forget(session: Session): void {
    const use = this.uses.get(session);
    if (use === undefined) return;
    this.uses.delete(session);
    this.free(use);
  }

  /** Deletes every session and waits at most `ms` for what is still going on. */
  async close(ms: number): Promise<void> {
    this.closed = true;
    for (const use of ["statement", "own"] as const) {
      for (const { go } of this.waiting[use].splice(0)) go();
    }
    for (const session of this.idle.splice(0)) void this.deleteBehind(session);
    await within(ms, this.quiet());
  }

  private async quiet(): Promise<void> {
    while (this.behind.size > 0) {
      // oxlint-disable-next-line no-await-in-loop -- a session made for nobody is deleted once it is there.
      await Promise.all(this.behind);
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const over = Promise.withResolvers<void>();
    const { promise } = over;
    this.behind.add(promise);
    const end = (): void => {
      this.behind.delete(promise);
      over.resolve();
    };
    work.then(end, end);
    return work;
  }

  private deleteBehind(session: Session): Promise<boolean> {
    const time = { deadline: Date.now() + OWN_TIME_MS, signal: never };
    return this.track(
      this.options.client.call("DeleteSession", { name: session.name }, time).then(
        () => true,
        (error: unknown) => error instanceof SpannerError && error.facts.code === CODE.NOT_FOUND,
      ),
    );
  }

  private async slot(use: SessionUse, deadline: number, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new SpannerError("connection", CLOSED);
    signal.throwIfAborted();
    if (this.busy[use] < SLOTS[use]) {
      this.busy[use] += 1;
      return;
    }
    const line = this.waiting[use];
    const turn = Promise.withResolvers<boolean>();
    const waiter: Waiter = { go: () => turn.resolve(true) };
    line.push(waiter);
    // Out of the line at once: a slot handed to a waiter that has left would be lost.
    const leave = (): void => {
      const at = line.indexOf(waiter);
      if (at !== -1) line.splice(at, 1);
      turn.resolve(false);
    };
    const timer = setTimeout(leave, Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", leave, { once: true });
    // Whoever frees a slot hands it on, so it stays counted as busy.
    const mine = await turn.promise;
    clearTimeout(timer);
    signal.removeEventListener("abort", leave);
    if (!mine) {
      signal.throwIfAborted();
      throw new SpannerError("pool-exhausted", NO_TIME);
    }
    if (this.closed) throw new SpannerError("connection", CLOSED);
  }

  private free(use: SessionUse): void {
    const next = this.waiting[use].shift();
    if (next === undefined) this.busy[use] -= 1;
    else next.go();
  }

  /** Makes a session on a time of its own, so one whose caller has gone is not lost at the server. */
  private async make(use: SessionUse, deadline: number, signal: AbortSignal): Promise<Session> {
    const { client, databaseName, role } = this.options;
    const making = client
      .call(
        "CreateSession",
        { database: databaseName, session: role === undefined ? {} : { creator_role: role } },
        { deadline: Date.now() + OWN_TIME_MS, signal: never },
      )
      .then(({ name }): Session => ({ name, usedAt: this.now() }));
    const gone = Promise.withResolvers<"gone">();
    const leave = (): void => gone.resolve("gone");
    const timer = setTimeout(leave, Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", leave, { once: true });
    try {
      const made = await Promise.race([making, gone.promise]);
      if (made !== "gone") {
        this.uses.set(made, use);
        return made;
      }
    } catch (error) {
      this.free(use);
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", leave);
    }
    this.keep(use, making);
    signal.throwIfAborted();
    throw new SpannerError("timeout", "Spanner has not answered the start of a session in time.");
  }

  /** Puts a session whose caller has gone into the pool once it is made. */
  private keep(use: SessionUse, making: Promise<Session>): void {
    void this.track(
      making.then(
        (session) => {
          this.uses.set(session, use);
          this.release(session);
        },
        () => this.free(use),
      ),
    );
  }
}
