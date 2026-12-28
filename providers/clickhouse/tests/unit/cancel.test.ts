/**
 * The cancel of a statement the session is running (src/cancel.ts): which failures of the `KILL QUERY` answer that the
 * run was not stopped, and which raise.
 *
 * The server's own answers to the KILL, and the run id map, are held through the provider's cancel call in
 * tests/integration/clickhouse-provider.test.ts; here `cancelRun` is handed a statement runner that fails as the case
 * needs, and `closeSession` a transport that does.
 */
import { describe, expect, test } from "bun:test";
import { cancelRun, RunningQueries, STOPPED_RUNS_KEPT, stopOnAbort } from "../../src/cancel";
import { closeSession } from "../../src/provider";
import { type ClickHouseQueryResult, ClickHouseTransportError } from "../../src/transport";

/** A session running the run `q-1`. */
function running(): RunningQueries {
  const queries = new RunningQueries();
  queries.begin("q-1");
  return queries;
}

describe("cancelRun", () => {
  test("a KILL the transport fails to send or the server refuses answers false: the run was not stopped", async () => {
    const refused = new ClickHouseTransportError(
      "Code: 497. DB::Exception: Not enough privileges",
      497,
      "ACCESS_DENIED",
    );
    const unreached = new ClickHouseTransportError("The request failed", 0, undefined, "refused");

    const answers = await Promise.all(
      [refused, unreached].map((failure) => cancelRun(running(), () => Promise.reject(failure), "q-1")),
    );

    expect(answers).toEqual([false, false]);
  });

  test("a stopped run's answer is kept after it ended for the newest runs only, and a run never stopped is forgotten", async () => {
    const queries = new RunningQueries();
    const kills: string[] = [];
    const killed = (sql: string) => {
      kills.push(sql);
      return Promise.resolve({ rows: [{ kill_status: "finished" }] } as unknown as ClickHouseQueryResult);
    };
    const runIds = Array.from({ length: STOPPED_RUNS_KEPT + 1 }, (_, index) => `q-${index}`);
    for (const runId of runIds) {
      queries.begin(runId);
      // oxlint-disable-next-line no-await-in-loop -- one run stopped and ended at a time, so their order is the case's.
      await cancelRun(queries, killed, runId);
      queries.end(runId);
    }
    queries.begin("q-never-stopped");
    queries.end("q-never-stopped");

    const answers = await Promise.all(
      [runIds[0], runIds[1], runIds.at(-1), "q-never-stopped"].map((runId) =>
        cancelRun(queries, killed, runId as string),
      ),
    );

    expect(answers).toEqual([false, true, true, false]);
    expect(kills).toHaveLength(STOPPED_RUNS_KEPT + 1);
  });

  test("a defect while sending the KILL raises, rather than being answered as a run not stopped", async () => {
    const defect = new TypeError("Cannot read properties of undefined (reading 'rows')");

    await expect(cancelRun(running(), () => Promise.reject(defect), "q-1")).rejects.toBe(defect);
  });
});

describe("stopOnAbort", () => {
  test("a KILL that raises aborts the request of the run a cancel asked to stop", async () => {
    const queries = running();
    const defect = new TypeError("a defect");
    const request = stopOnAbort(queries, () => Promise.reject(defect), "q-1", new AbortController().signal);
    const aborted = new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }));
    queries.waits("q-1", request.abortUnless);

    await expect(cancelRun(queries, () => Promise.reject(defect), "q-1")).rejects.toBe(defect);

    await aborted;
    expect(request.signal.aborted).toBe(true);
  });
});

describe("closeSession", () => {
  test("closes every socket of the session whatever becomes of the KILL of a read", async () => {
    const queries = new RunningQueries();
    queries.begin("q-1", true);
    const defect = new TypeError("a defect");
    const closed: string[] = [];
    const transport = {
      query: () => Promise.reject(defect),
      queryInParts: () => Promise.reject(defect),
      closeStatements: () => void closed.push("statements"),
      close: () => void closed.push("all"),
    };

    const closing = closeSession({ transport, running: queries, readOnlyProfile: false, pinnedDatabase: "demo" });

    await expect(closing).rejects.toBe(defect);
    expect(closed).toEqual(["statements", "all"]);
  });
});
