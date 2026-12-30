/**
 * How one statement of the editor ends before its time. A cancel, the end of the call and the end of the statement's
 * time all ask for the same stop, which runs once.
 *
 * Closing the connection ends nothing: the server carries a read and a write out whoever still waits for it. So a stop
 * finds the statement by its mark and ends it there, while the request stays open, since its answer says what became
 * of the statement.
 */
import { asText, type ResultSet } from "./answer";
import type { Client } from "./client";

export type StopReason = "cancelled" | "timeout";

/** How long a stop works, how often it looks, and how long it waits between two looks. */
const STOP_MS = 5_000;
const MAX_LOOKS = 20;
const LOOK_AGAIN_MS = 100;
/** The looks behind an answer that never came, all within a second. */
const LATE_LOOKS = 3;
const LATE_LOOK_AGAIN_MS = 300;
const ANSWER_MIB = 1;

/** The search for a mark, as the server writes a comment it keeps. It does not find itself: a literal is not kept. */
const lookupOf = (mark: string): string =>
  `SELECT c.ProcessID, c.SQLStatementID FROM INFORMATION_SCHEMA.CURRENT_STATEMENTS c JOIN INFORMATION_SCHEMA.STATEMENTS s ON s.Hash = c.StatementIndexHash WHERE s.Statement LIKE '%#TAG   ${mark}   *%'`;

const pause = (ms: number): Promise<void> => new Promise((later) => setTimeout(later, ms));

/** What ends the statement of a row, or undefined for a row that names none. */
function cancelOf([row]: ResultSet["rows"]): string | undefined {
  const [process, statement] = [asText(row?.[0]), asText(row?.[1])];
  return /^\d{1,19}$/.test(process) && /^\d{1,19}$/.test(statement)
    ? `CANCEL QUERY ${process} IDENTIFIED BY ${statement}`
    : undefined;
}

async function rowsOf(
  client: Client,
  mark: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ResultSet["rows"]> {
  const sets = await client.queryForStop({ sql: lookupOf(mark), max: 2 }, { signal, timeoutMs, maxMiB: ANSWER_MIB });
  return sets[0]?.rows ?? [];
}

/** Whether a statement with this mark is found running, or undefined where the server does not say. */
export async function stillRuns(client: Client, mark: string): Promise<boolean | undefined> {
  const { signal } = new AbortController();
  try {
    for (let look = 0; look < LATE_LOOKS; look++) {
      // oxlint-disable-next-line no-await-in-loop -- one look proves nothing, so the next follows the one before.
      if (look > 0) await pause(LATE_LOOK_AGAIN_MS);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if ((await rowsOf(client, mark, STOP_MS, signal)).length > 0) return true;
    }
    return false;
  } catch {
    // The question is asked behind a failure that is told already.
    return undefined;
  }
}

export interface Stop {
  /** Ends what of the run waits to be written to a connection. */
  readonly unsent: AbortSignal;
  /** Closes the request of the statement. */
  readonly cut: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** A request of the run goes to the transport now, with this mark or with none. */
  sending(mark: string | undefined): void;
  /** The run is over; `ended` says whether its stop was its end. */
  over(ended: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

export function createStop(client: Client): Stop {
  const [unsent, cut] = [new AbortController(), new AbortController()];
  const finished = Promise.withResolvers<boolean>();
  let sent: { readonly mark: string | undefined } | undefined;
  const run = { isOver: false };
  let reason: StopReason | undefined;

  /** Waits for the end of the run, for at most `ms`. */
  const waitForEnd = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([finished.promise, new Promise((later) => (timer = setTimeout(later, Math.max(0, ms))))]);
    clearTimeout(timer);
  };

  /** Ends the statement on the server once. A failure is no end: the next look tries again. */
  const endOnServer = async (mark: string, timeoutMs: number): Promise<void> => {
    const bounds = { signal: cut.signal, timeoutMs, maxMiB: ANSWER_MIB };
    try {
      const rows = await rowsOf(client, mark, timeoutMs, cut.signal);
      // Two rows of one mark are not expected, and a doubt ends nothing.
      const sql = rows.length === 1 ? cancelOf(rows) : undefined;
      if (sql !== undefined && !run.isOver) await client.queryForStop({ sql, max: 1 }, bounds);
    } catch {
      // The statement may have ended meanwhile, which its own answer tells.
    }
  };

  const endStatement = async (): Promise<void> => {
    const until = performance.now() + STOP_MS;
    // A request that was not written yet has ended by now, and nothing is asked for it.
    await waitForEnd(0);
    const mark = sent?.mark;
    for (let look = 0; look < MAX_LOOKS && !run.isOver; look++) {
      const left = until - performance.now();
      if (mark === undefined || left <= 0) break;
      // oxlint-disable-next-line no-await-in-loop -- looked for again only after the look before.
      await endOnServer(mark, left);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await waitForEnd(LOOK_AGAIN_MS);
    }
    if (mark !== undefined) await waitForEnd(until - performance.now());
    if (!run.isOver) cut.abort();
  };

  return {
    unsent: unsent.signal,
    cut: cut.signal,
    get reason() {
      return reason;
    },
    sending(mark) {
      sent = { mark };
    },
    over(ended) {
      run.isOver = true;
      finished.resolve(ended);
    },
    stop(asked) {
      if (reason !== undefined || run.isOver) return finished.promise;
      reason = asked;
      unsent.abort();
      if (sent !== undefined) void endStatement();
      return finished.promise;
    },
  };
}
