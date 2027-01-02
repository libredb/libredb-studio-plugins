/**
 * How one statement of the editor ends before its time. A cancel, the end of the call and the end of the statement's
 * time all ask for the same stop, which runs once.
 *
 * The server carries a statement out whoever still waits for it, a read as well as a write. So a stop finds it on the
 * server by its mark and ends it there, again and again until the statement has answered: a request that is still on
 * its way is found once it arrives.
 */
import { ask } from "./answer";
import type { Client } from "./client";
import { CratedbError, isOutOfSight } from "./errors";
import { lookupOf } from "./mark";

export type StopReason = "cancelled" | "timeout";

/** Why a statement may still run on the server although its connection was closed. */
export type LeftRunning = "not-readable" | "takes-no-kill" | "not-listed" | "not-confirmed";

/** How long a stop looks for the end of a statement, and how long it waits between two looks. */
const STOP_MS = 10_000;
const LOOK_AGAIN_MS = 200;
/** How long the server may list no such statement before it is taken for one that lists none. */
const UNLISTED_MS = 2_000;
/** The code of a node that takes reads alone. */
const READ_ONLY_NODE = 4031;

export interface Stop {
  /** Ends the statement until it can be written to a connection. */
  readonly unsent: AbortSignal;
  /** Closes the statement's connection. */
  readonly cut: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** How far the run has come. */
  readonly phase: "asking" | "sent" | "reading" | "over";
  /** Why the server may still run the statement, or undefined where it does not. */
  readonly left: LeftRunning | undefined;
  /** The statement goes to the transport now. */
  sending(): void;
  /** Its rows are coming, so it has ended on the server, and closing it is enough. */
  reading(): void;
  /** The run is over; `stopped` says whether a stop was its end. */
  over(stopped: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

/** An id as the server writes one, which is all that may stand in a KILL. */
const isId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

export function createStop(client: Client, mark: string): Stop {
  const [unsent, cut] = [new AbortController(), new AbortController()];
  const ended = Promise.withResolvers<boolean>();
  let phase: Stop["phase"] = "asking";
  let reason: StopReason | undefined;
  let left: LeftRunning | undefined;

  /** Waits for the end of the run, for at most `ms`. */
  const waitForEnd = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended.promise, new Promise((later) => (timer = setTimeout(later, ms)))]);
    clearTimeout(timer);
  };

  /** Looks for the statement once and ends it. A failure that may pass is no end: the next look tries again. */
  const endOnServer = async (timeoutMs: number): Promise<LeftRunning | "asked" | "no-row"> => {
    const bounds = { signal: cut.signal, timeoutMs };
    try {
      const found = await ask((request) => client.sendStop(request, bounds), ...lookupOf(mark));
      const ids = found.map(({ id }) => id).filter(isId);
      await Promise.all(ids.map((id) => client.sendStop({ sql: `KILL '${id}'` }, bounds)));
      return ids.length === 0 ? "no-row" : "asked";
    } catch (error) {
      if (isOutOfSight(error)) return "not-readable";
      return error instanceof CratedbError && error.facts.code === READ_ONLY_NODE ? "takes-no-kill" : "asked";
    }
  };

  const isSent = (): boolean => phase === "sent";

  async function endSent(): Promise<void> {
    const started = performance.now();
    let isListed = false;
    // A statement that was not written yet has ended by now, and nothing is asked for it.
    await waitForEnd(0);
    while (isSent()) {
      const gone = performance.now() - started;
      // oxlint-disable-next-line no-await-in-loop -- looked for again only after the look before.
      const found = gone >= STOP_MS ? "not-confirmed" : await endOnServer(STOP_MS - gone);
      if (!isSent()) return;
      isListed ||= found === "asked";
      if (found === "no-row" || found === "asked") {
        if (isListed || performance.now() - started < UNLISTED_MS) {
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await waitForEnd(LOOK_AGAIN_MS);
          continue;
        }
        left = "not-listed";
      } else left = found;
      cut.abort();
      return;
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
    get left() {
      return left;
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
      if (phase === "reading") {
        cut.abort();
        // Nobody may be reading the rows now, so no failure of a read will tell this end.
        ended.resolve(true);
      } else if (isSent()) void endSent();
      return ended.promise;
    },
  };
}
