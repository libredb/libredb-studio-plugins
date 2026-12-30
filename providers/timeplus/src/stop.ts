/**
 * How one statement of the editor ends before its own end. A cancel, the end of the call, the end of the statement's
 * time, the end of a read that waits for new rows and a result closed early all ask for the same stop, which runs once.
 *
 * Closing the connection does not end a statement on the server, so the stop names it there and ends it, again and
 * again until it is over: a request that is still on its way is found once it arrives. The server does not list an
 * INSERT, so nothing can end one: its connection is closed, and the user is told that it goes on.
 */
import type { Client } from "./client";
import { isRefusal } from "./errors";
import { asText } from "./names";
import type { StatementKind } from "./statement";

/** Why a run was stopped; `enough` is no failure: the rows that came are the answer. */
export type StopReason = "cancelled" | "timeout" | "enough";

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
  /** Whether nobody can say that the statement ended. */
  readonly unconfirmed: boolean;
  /** The statement goes to the transport now. */
  sending(): void;
  /** The head of its answer came, so the server knows the statement. */
  reading(): void;
  /** The run is over; `stopped` says whether a stop was its end, and `neverSent` that the server never got it. */
  over(stopped: boolean, neverSent?: boolean): void;
  /**
   * Ends the run, and answers whether that was its end, once it is known. Of a statement that changes something it is
   * not: the server says that it cancelled one whose work it has done.
   */
  stop(reason: StopReason): Promise<boolean>;
  /** Waits for what the server says of a statement it knows, where a stop is out for one. */
  settled(): Promise<void>;
}

export function createStop(client: Client, queryId: string, kind: StatementKind): Stop {
  const [unsent, cut] = [new AbortController(), new AbortController()];
  const ended = Promise.withResolvers<boolean>();
  let phase: Stop["phase"] = "asking";
  let reason: StopReason | undefined;
  let unconfirmed = false;
  /** Whether a stop is out for a statement the server knows, so that the stop alone says when it ended. */
  let isKnown = false;

  /** Waits for the end of the run, for at most `ms`. */
  const waitForEnd = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended.promise, new Promise((later) => (timer = setTimeout(later, ms)))]);
    clearTimeout(timer);
  };

  const giveUp = (): void => {
    unconfirmed = true;
    cut.abort();
  };

  /** Ends the statement on the server once, and answers what the server said: nothing of it runs now, no, or nothing. */
  const endOnServer = async (timeoutMs: number): Promise<"ended" | "refused" | "unknown"> => {
    const request = { sql: `KILL QUERY WHERE query_id = ${asText(queryId)} SYNC` };
    try {
      await client.sendAside(request, { signal: new AbortController().signal, timeoutMs });
      return "ended";
    } catch (error) {
      return isRefusal(error) || client.closed ? "refused" : "unknown";
    }
  };

  const isOut = (): boolean => phase === "sent" || phase === "reading";

  async function endStatement(): Promise<void> {
    const until = performance.now() + STOP_MS;
    // A statement that was not written yet has ended by now, and nothing is asked for it.
    await waitForEnd(0);
    while (isKnown || isOut()) {
      isKnown ||= phase === "reading";
      // Nobody reads its rows from now on. The server ends it all the same.
      if (isKnown) cut.abort();
      const left = until - performance.now();
      // oxlint-disable-next-line no-await-in-loop -- looked for again only after the look before.
      const said = left <= 0 ? "refused" : await endOnServer(left);
      if (said === "refused") {
        // Unless it answered meanwhile.
        if (isKnown || isOut()) giveUp();
        break;
      }
      // One the server knew and does not find any more has ended. Another may still be on its way.
      if (said === "ended" && isKnown) break;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await waitForEnd(LOOK_AGAIN_MS);
    }
    ended.resolve(!unconfirmed && kind !== "other");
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
    },
    over(stopped, neverSent = phase === "asking") {
      phase = "over";
      if (!isKnown) ended.resolve(stopped && !unconfirmed && (kind !== "other" || neverSent));
    },
    stop(asked) {
      if (reason !== undefined || phase === "over") return ended.promise;
      reason = asked;
      unsent.abort();
      if (phase === "asking") return ended.promise;
      if (kind === "insert") {
        void waitForEnd(0).then(() => {
          if (phase !== "over") giveUp();
          ended.resolve(false);
        });
      } else {
        isKnown = phase === "reading";
        void endStatement();
      }
      return ended.promise;
    },
    async settled() {
      if (reason !== undefined && phase === "reading") await ended.promise;
    },
  };
}
