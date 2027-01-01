/**
 * The connections of a session. A call takes the one that is idle or dials one, and gives it back behind a whole
 * answer; a result that goes on keeps the one it was read on, since a server's place in an answer belongs to it.
 *
 * A server counts wrong passwords and may lock the account behind them. So one that was refused is not sent again for a
 * while (refused-sign-ins.ts), and calls that come together sign in one by one.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import { type Connection, openConnection, type Wait } from "./connection";
import type { ConnectionOptions } from "./connection-options";
import { egressLookup } from "./egress";
import { connectionError, hasCode, LdapError, stopped, timedOut, tooLarge } from "./errors";
import { CODES } from "./refusals";
import { keepRefusal, keptRefusal } from "./refused-sign-ins";

/** The time of one call: what stops it, when it is over in milliseconds since 1970, and the sentence that says so. */
export type CallTime = Wait;

/** The requests of one call. */
export interface Reader {
  readonly options: ConnectionOptions;
  /** Counts what the call reads, and refuses it above its bound. */
  count(bytes: number): void;
  /** The time a request of the call has from now on. */
  wait(): Wait;
  /**
   * Does `work` on a connection of the session, which is then the caller's: to give back, to keep or to destroy.
   * Where `work` fails the connection is destroyed.
   */
  take<T>(
    work: (connection: Connection) => Promise<T>,
  ): Promise<{ readonly connection: Connection; readonly value: T }>;
  /** Hands back a connection whose last answer was whole. */
  giveBack(connection: Connection): void;
}

export interface Client {
  reader(time: CallTime): Reader;
  close(): void;
}

const REQUEST_LATE = `The server did not answer within ${BOUNDS.requestMs / 1_000} s.`;
const TOO_MUCH = "The answer passed 32 MiB. Name fewer attributes, or a smaller -z.";

/** Settles with `promise`, whatever came of it, or as the wait ends. */
export function settled(promise: Promise<unknown>, { signal, until, late }: Wait): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (settle: () => void): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => done(() => reject(stopped(signal)));
    const timer = setTimeout(() => done(() => reject(timedOut(late))), Math.max(0, until - Date.now()));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => done(resolve),
      () => done(resolve),
    );
    if (signal.aborted) onAbort();
  });
}

export function createClient(options: ConnectionOptions, egress: SocketEgress | undefined): Client {
  const closing = new AbortController();
  let idle: { readonly connection: Connection; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  /** The dial that is out. */
  let dialling: Promise<unknown> | undefined;
  /** The connections of calls and of results that go on. */
  const taken = new Set<Connection>();

  function takeIdle(): Connection | undefined {
    const held = idle;
    idle = undefined;
    clearTimeout(held?.timer);
    return held?.connection.isOpen === true ? held.connection : undefined;
  }

  async function dial(wait: Wait): Promise<Connection> {
    for (let out = dialling; out !== undefined; out = dialling) {
      // oxlint-disable-next-line no-await-in-loop -- one sign-in at a time, since each wrong one counts.
      await settled(out, wait);
      const given = takeIdle();
      if (given !== undefined) {
        taken.add(given);
        return given;
      }
    }
    const refused = keptRefusal(options);
    if (refused !== undefined) throw refused;
    if (closing.signal.aborted) throw connectionError("The connection was closed.");
    const signal = AbortSignal.any([wait.signal, closing.signal]);
    const dialled = openConnection(options, egressLookup(egress, options.host), { ...wait, signal });
    dialling = dialled;
    try {
      const connection = await dialled;
      for (const each of taken) if (each.isEnded) taken.delete(each);
      taken.add(connection);
      return connection;
    } catch (error) {
      if (hasCode(error, CODES.invalidCredentials)) keepRefusal(options, error);
      throw error;
    } finally {
      dialling = undefined;
    }
  }

  function reader(time: CallTime): Reader {
    let received = 0;
    const wait = (): Wait => {
      const until = Date.now() + BOUNDS.requestMs;
      return until < time.until ? { signal: time.signal, until, late: REQUEST_LATE } : time;
    };

    async function on<T>(connection: Connection, work: (connection: Connection) => Promise<T>) {
      try {
        return { connection, value: await work(connection) };
      } catch (error) {
        connection.destroy();
        taken.delete(connection);
        throw error;
      }
    }

    return {
      options,
      count(bytes) {
        received += bytes;
        if (received > BOUNDS.callBytes) throw tooLarge(TOO_MUCH);
      },
      wait,
      async take(work) {
        if (time.signal.aborted) throw stopped(time.signal);
        if (time.until <= Date.now()) throw timedOut(time.late);
        const held = takeIdle();
        if (held !== undefined) {
          taken.add(held);
          try {
            return await on(held, work);
          } catch (error) {
            // A server lets go of a connection nobody used for a while. A search changes nothing, so the one it did not
            // answer with a byte is sent once more.
            const isOver = time.signal.aborted || time.until <= Date.now();
            const isLost = error instanceof LdapError && error.kind === "connection";
            if (held.wasAnswered || isOver || !isLost) throw error;
          }
        }
        return on(await dial(time), work);
      },
      giveBack(connection) {
        taken.delete(connection);
        if (closing.signal.aborted || !connection.isOpen || idle !== undefined) {
          connection.close();
          return;
        }
        const timer = setTimeout(() => takeIdle()?.close(), BOUNDS.idleMs);
        // The session alone does not keep a process alive.
        timer.unref();
        idle = { connection, timer };
      },
    };
  }

  return {
    reader,
    close() {
      closing.abort();
      takeIdle()?.close();
      for (const connection of taken) connection.destroy();
      taken.clear();
    },
  };
}
