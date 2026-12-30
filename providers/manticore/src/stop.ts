/**
 * How one statement of the editor ends before its time. A cancel, the end of the call and the end of the statement's
 * time all ask for the same stop, which runs once.
 *
 * The server goes on with a statement whose connection is closed. A search ends where `KILL` names its connection, whose
 * number the run asked for first; a write does not end by anything, so the stop waits for its answer instead and tells
 * what became of it.
 */
import type { Client } from "./client";
import { ManticoreError } from "./errors";

export type StopReason = "cancelled" | "timeout";

/** How long a search is asked to end, and how long the stop waits before it asks again. */
const KILL_MS = 2_000;
const AGAIN_MS = 100;
/** The time of the one KILL that follows the closed connection. */
const LAST_KILL_MS = 500;
/** How long the answer of a write is waited for. */
const WRITE_MS = 10_000;
/** What is kept of the call for its own answer. */
const KEPT_MS = 250;

/** What became of the statement's request: an answer, none, or it never left this process. */
export type Came = "answered" | "lost" | "never-sent";

export interface Stop {
  /** Ends what the run asks before its statement is sent, and the statement until it can be written to a connection. */
  readonly unsent: AbortSignal;
  /** Closes the statement's connection. */
  readonly cut: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** Whether the statement was handed to the transport. */
  readonly sent: boolean;
  /** The statement goes to the transport now, over the server's connection `id` where the server told it. */
  sending(id: number | undefined): void;
  /** The statement has its answer, or will have none. */
  came(how: Came): void;
  /** Waits until the stop is through, and answers whether the statement is known to have ended on the server. */
  settled(): Promise<boolean>;
  /** The run is over; `stopped` says whether a stop was its end. */
  over(stopped: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

/**
 * @param isRead Whether the statement only reads, so KILL ends it and nothing is lost with it.
 * @param deadline The end of the call, in milliseconds since the epoch.
 */
export function createStop(client: Client, { isRead, deadline }: { isRead: boolean; deadline: number }): Stop {
  const [unsent, cut] = [new AbortController(), new AbortController()];
  const ended = Promise.withResolvers<boolean>();
  const arrived = Promise.withResolvers<void>();
  let phase: "asking" | "sent" | "come" | "over" = "asking";
  let came: Came | undefined;
  let reason: StopReason | undefined;
  let connection: number | undefined;
  let ending: Promise<boolean> = Promise.resolve(false);

  const isSent = (): boolean => phase === "sent";

  /** Waits for the statement's answer, for at most `ms`. */
  const waitForAnswer = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([arrived.promise, new Promise((later) => (timer = setTimeout(later, ms)))]);
    clearTimeout(timer);
  };

  /**
   * Asks the server once to end the search, and answers whether the user may. Nothing else it answers tells of the
   * search: it takes a KILL where the search goes on, and no longer knows a connection it was told to end.
   */
  const kill = async (id: number, timeoutMs: number): Promise<boolean> => {
    try {
      await client.sendStop(`KILL ${id}`, { signal: new AbortController().signal, timeoutMs, most: "value" });
      return true;
    } catch (error) {
      return !(error instanceof ManticoreError && error.kind === "permission");
    }
  };

  const left = (most: number): number => Math.max(0, Math.min(most, deadline - Date.now() - KEPT_MS));

  async function endRead(): Promise<boolean> {
    const id = connection;
    const until = performance.now() + left(KILL_MS);
    // A statement that was not written yet has ended by now, and nothing is asked for it.
    await waitForAnswer(0);
    let may = id !== undefined;
    while (isSent() && may && performance.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other: a KILL ahead of its statement ends nothing.
      may = await kill(id as number, Math.max(1, until - performance.now()));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (may) await waitForAnswer(Math.min(AGAIN_MS, Math.max(0, until - performance.now())));
    }
    if (came !== undefined && came !== "lost") return true;
    cut.abort();
    if (may) await kill(id as number, LAST_KILL_MS);
    // Only its answer says that a search has ended, and none can come any more.
    return false;
  }

  async function endWrite(): Promise<boolean> {
    await waitForAnswer(left(WRITE_MS));
    cut.abort();
    return came !== undefined && came !== "lost";
  }

  return {
    unsent: unsent.signal,
    cut: cut.signal,
    get reason() {
      return reason;
    },
    get sent() {
      return phase !== "asking";
    },
    sending(id) {
      connection = id;
      phase = "sent";
    },
    came(how) {
      came = how;
      phase = "come";
      arrived.resolve();
    },
    settled: () => ending,
    over(stopped) {
      phase = "over";
      ended.resolve(stopped);
    },
    stop(asked) {
      if (reason !== undefined || phase === "over") return ended.promise;
      reason = asked;
      unsent.abort();
      if (isSent()) ending = isRead ? endRead() : endWrite();
      return ended.promise;
    },
  };
}
