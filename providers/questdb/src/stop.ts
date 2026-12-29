/**
 * How one statement of the editor ends before its time. A cancel, the end of the call and the end of the statement's
 * time all ask for the same stop, which runs once.
 *
 * Closing the connection ends a read, but the server carries a write out whoever still waits for it. So where the
 * statement may write, the stop finds it on the server by its mark and ends it there, again and again until the
 * statement has answered: a request that is still on its way is found once it arrives.
 */
import { ask } from "./answer";
import type { Client } from "./client";
import { lookupOf } from "./mark";

export type StopReason = "cancelled" | "timeout";

/** How long a stop looks for the end of a statement, and how long it waits between two looks. */
const STOP_MS = 10_000;
const LOOK_AGAIN_MS = 100;

export interface Stop {
  /** Ends what the run asks before its statement is sent, and the statement until it can be written to a connection. */
  readonly unsent: AbortSignal;
  /** Closes the statement's connection. */
  readonly cut: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** How far the run has come. */
  readonly phase: "asking" | "sent" | "reading" | "over";
  /** Whether the server never said that the statement ended. */
  readonly unconfirmed: boolean;
  /** The statement goes to the transport now. */
  sending(): void;
  /** Its rows are coming, so it is a read, and closing it is its end. */
  reading(): void;
  /** The run is over; `stopped` says whether a stop was its end. */
  over(stopped: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

const isId = (id: unknown): boolean => typeof id === "string" && /^\d{1,19}$/.test(id);

export function createStop(client: Client, mark: string, readOnly: boolean): Stop {
  const [unsent, cut] = [new AbortController(), new AbortController()];
  const ended = Promise.withResolvers<boolean>();
  let phase: Stop["phase"] = "asking";
  let reason: StopReason | undefined;
  let unconfirmed = false;

  /** Waits for the end of the run, for at most `ms`. */
  const waitForEnd = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended.promise, new Promise((later) => (timer = setTimeout(later, ms)))]);
    clearTimeout(timer);
  };

  /** Ends the statement on the server once. A failure is no end: the next look tries again. */
  const endOnServer = async (timeoutMs: number): Promise<"asked" | "disabled"> => {
    const bounds = { signal: cut.signal, timeoutMs };
    try {
      const found = await ask((request) => client.sendStop(request, bounds), lookupOf(mark));
      for (const { query_id: id } of found) {
        // oxlint-disable-next-line no-await-in-loop -- one statement has one row, and more than one is not expected.
        if (isId(id)) await client.sendStop({ route: "exec", sql: `CANCEL QUERY ${id as string}` }, bounds);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("Query cancellation is disabled")) return "disabled";
    }
    return "asked";
  };

  const isSent = (): boolean => phase === "sent";

  async function endWrite(): Promise<void> {
    const until = performance.now() + STOP_MS;
    // A statement that was not written yet has ended by now, and nothing is asked for it.
    await waitForEnd(0);
    while (isSent()) {
      const left = until - performance.now();
      if (left <= 0) {
        unconfirmed = true;
        cut.abort();
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- looked for again only after the look before.
      if ((await endOnServer(left)) === "disabled") {
        // Such a server takes no write either, so what runs is a read.
        cut.abort();
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await waitForEnd(LOOK_AGAIN_MS);
    }
  }

  return {
    unsent: unsent.signal,
    cut: cut.signal,
    get reason() {
      return reason;
    },
    get phase() {
      return phase;
    },
    get unconfirmed() {
      return unconfirmed;
    },
    sending() {
      phase = "sent";
    },
    reading() {
      phase = "reading";
      if (reason !== undefined) cut.abort();
    },
    over(stopped) {
      phase = "over";
      ended.resolve(stopped);
    },
    stop(asked) {
      if (reason !== undefined || phase === "over") return ended.promise;
      reason = asked;
      unsent.abort();
      if (readOnly || phase === "reading") cut.abort();
      else if (isSent()) void endWrite();
      // Nobody may be reading the rows now, so no failure of a read will tell this end.
      if (phase === "reading") ended.resolve(true);
      return ended.promise;
    },
  };
}
