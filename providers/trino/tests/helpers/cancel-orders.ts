/**
 * The orders in which a run's cancel and the abort of its caller's signal reach the package, for the live scripts: each
 * order at moments from 0 to 6 ms after the start, where the coordinator may not have taken the statement up yet. Studio
 * aborts the signal first and sends the cancel right behind it.
 */
import { setTimeout as sleep } from "node:timers/promises";

const ORDERS = ["cancel", "abort, then cancel", "cancel, then abort", "abort alone"] as const;

/** How many runs each order has. */
const RUNS = 13;

/** The last moment, in milliseconds after the start. */
const LAST_MS = 6;

/** How long the cluster is given to end them: Presto answers the first link a second time within a second. */
const ENDED_AFTER_MS = 1600;

/** A statement that reads for minutes, unless it is ended. */
const slow = (tag: string) =>
  `SELECT count(*) AS "${tag}" FROM tpch.sf1.lineitem a CROSS JOIN (SELECT * FROM tpch.tiny.lineitem LIMIT 1500) b ` +
  "WHERE (a.orderkey * b.orderkey) % 7 = 3";

interface Calls {
  execute(statement: string, runId: string, signal: AbortSignal): Promise<unknown>;
  cancel(runId: string): Promise<{ readonly cancelled: boolean }>;
  /** The rows of a statement. */
  rows(statement: string): Promise<readonly (readonly unknown[])[]>;
}

/** Fails where a statement runs on, or where a cancel is not answered as done. */
export async function cancelInEveryOrder({ execute, cancel, rows }: Calls): Promise<void> {
  for (const order of ORDERS) {
    const tag = `order_${order.replaceAll(/\W+/g, "_")}`;
    const told: (boolean | undefined)[] = [];
    for (let at = 0; at < RUNS; at++) {
      const runId = `${tag}_${at}`;
      const caller = new AbortController();
      const run = execute(slow(runId), runId, caller.signal).then(
        () => "answered",
        () => "failed",
      );
      // oxlint-disable-next-line no-await-in-loop -- one run at a time, each cancelled at its own moment.
      await sleep((at * LAST_MS) / (RUNS - 1));
      if (order === "abort, then cancel" || order === "abort alone") caller.abort();
      const cancelled = order === "abort alone" ? undefined : cancel(runId);
      if (order === "cancel, then abort") caller.abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      told.push((await cancelled)?.cancelled);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const became = await run;
      if (became !== "failed") throw new Error(`${order}: run ${at} was ${became}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- one order after the other.
    await sleep(ENDED_AFTER_MS);
    // The text is put together there, so that this statement does not find itself.
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const left = await rows(
      `SELECT query_id FROM system.runtime.queries WHERE query LIKE '%' || 'ord' || '${tag.slice(3)}' || '%' ` +
        "AND state NOT IN ('FINISHED', 'FAILED')",
    );
    if (left.length > 0) throw new Error(`${order}: ${left.length} of ${RUNS} statements run on`);
    if (told.includes(false)) throw new Error(`${order}: the cancels were answered ${told.join(", ")}`);
  }
}
