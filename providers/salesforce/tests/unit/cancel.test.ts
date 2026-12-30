/**
 * A stop, an answer, a failure and a close in every order that can happen, with a way of 20 ms in each direction. A
 * stop ends the request at once; Salesforce has no way to be told, and the words say so.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type FakeSalesforce, fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";
import type { Answer } from "../../src/client";
import { runStatement } from "../../src/execute";
import type { ApiRequest } from "../../src/operations";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { records } from "../helpers/run";
import { callContext, openContext, refusalOf, resultOf, served } from "../helpers/served";

const S = "SELECT Id, Name FROM Account";
const WHOLE = { unlimited: true } as const;
const PLACE = "/services/data/v67.0/query/01gRO0000016PIAYA2";
const ROUNDS = 20;
const NOT_TOLD =
  "Stopped. Salesforce was not told, as it has no way to: the query may run on there until it ends or times out, and its API call is counted once it arrived.";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the session before its server.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connected(options: SalesforceOptions = {}) {
  const server = await fakeSalesforce({ latencyMs: 20, queries: { [S]: { records: records(5_000) } }, ...options });
  const impl = served(server.port);
  const { handle } = await impl.open(openContext());
  let closed = false;
  const close = async () => {
    if (!closed) await impl.close(handle, callContext());
    closed = true;
  };
  cleanups.push(() => server.close(), close);
  const run = (runId?: string, signal?: AbortSignal) =>
    impl.console!.execute(
      handle,
      { statement: S, page: WHOLE, ...(runId === undefined ? {} : { runId }) },
      callContext(signal === undefined ? {} : { signal }),
    );
  const cancel = (runId: string) => impl.console!.cancel!(handle, { runId }, callContext());
  return { server, run, cancel, close };
}

const arrived = async (server: FakeSalesforce, operation: string, count = 1): Promise<void> => {
  // oxlint-disable-next-line no-await-in-loop -- asked again until it holds; the test's own time bounds it.
  while (server.count(operation) < count) await Bun.sleep(1);
};

describe("a stop", () => {
  test("while the first answer is on its way ends the run at once, and says what it leaves", async () => {
    const { server, run, cancel } = await connected();
    for (let round = 1; round <= ROUNDS; round += 1) {
      /* oxlint-disable no-await-in-loop -- one round after another. */
      const running = refusalOf(run("a"));
      await arrived(server, "query", round);
      expect(await cancel("a")).toEqual({ cancelled: true });
      expect(await running).toMatchObject({ kind: "cancelled", message: NOT_TOLD });
      /* oxlint-enable no-await-in-loop */
    }
    expect(server.count("more")).toBe(0);
  });

  test("while a later answer is on its way ends the pull, and the close after it", async () => {
    const { server, run, cancel } = await connected();
    for (let round = 1; round <= ROUNDS; round += 1) {
      /* oxlint-disable no-await-in-loop -- one round after another. */
      const reading = refusalOf(resultOf(await run("a")));
      await arrived(server, "more", round);
      expect(await cancel("a")).toEqual({ cancelled: true });
      expect(await reading).toMatchObject({ kind: "cancelled", message: NOT_TOLD });
      expect(await cancel("a")).toEqual({ cancelled: false });
      /* oxlint-enable no-await-in-loop */
    }
  });

  test("after the last answer finds nothing to stop, and the rows are whole", async () => {
    const { run, cancel } = await connected({ latencyMs: 0 });
    expect((await resultOf(await run("a"))).rows).toHaveLength(5_000);
    expect(await cancel("a")).toEqual({ cancelled: false });
  });

  test("behind a failure finds nothing to stop", async () => {
    const { run, cancel } = await connected({
      interrupt: ({ operation }) =>
        operation === "query" ? { status: 400, body: [{ errorCode: "MALFORMED_QUERY", message: "wrong" }] } : undefined,
    });
    expect((await refusalOf(run("a"))).message).toBe("wrong");
    expect(await cancel("a")).toEqual({ cancelled: false });
  });

  test("before anything was sent sends nothing", async () => {
    const { server, run } = await connected();
    const stopped = new AbortController();
    stopped.abort();
    await refusalOf(run("a", stopped.signal));
    expect(server.count("query")).toBe(0);
  });

  test("while the session is renewed says that nothing was sent", async () => {
    const { server, run, cancel } = await connected();
    server.endSessions();
    const running = refusalOf(run("a"));
    await arrived(server, "token", 2);
    await cancel("a");
    expect(await running).toMatchObject({ kind: "cancelled", message: "Stopped before anything was sent." });
    await Bun.sleep(60);
    expect(server.count("query")).toBe(1);
  });
});

test("a run of a name that is running is refused, and the first one goes on", async () => {
  const { run } = await connected();
  const first = run("a");
  expect((await refusalOf(run("a"))).message).toContain("already running");
  expect((await resultOf(await first)).rows).toHaveLength(5_000);
});

test("a close with two runs out ends both, one without a name too, and leaves no socket", async () => {
  const { server, run, close } = await connected();
  const runs = [refusalOf(run("a")), refusalOf(run())];
  await arrived(server, "query", 2);
  await close();
  for (const ended of await Promise.all(runs)) expect(ended.kind).toBe("cancelled");
  // oxlint-disable-next-line no-await-in-loop -- asked again until it holds; the test's own time bounds it.
  while (server.sockets.open > 0) await Bun.sleep(5);
});

test("a close waits until the request it ended is over", async () => {
  const first = { totalSize: 2, done: false, records: records(1), nextRecordsUrl: `${PLACE}-1` };
  const run = createRuns().start(undefined);
  let isOver = false;
  const send = async ({ operation }: ApiRequest): Promise<Answer> => {
    if (operation === "more") {
      await new Promise((resolve) => run.signal.addEventListener("abort", resolve));
      await Bun.sleep(20);
      isOver = true;
      throw new Error("stopped");
    }
    return { text: JSON.stringify(first), bytes: 1, lastModified: null, date: null, usage: undefined };
  };
  const { results } = await runStatement({
    sendFor: () => send,
    positions: createPositions(),
    run,
    statement: S,
    page: WHOLE,
    usage: () => undefined,
  });
  const source = results[0]!;
  const limit = { maxRows: 1, maxBytes: 1_000, measure: () => 1 };
  await source.next(limit);
  const pull = source.next(limit).catch(() => undefined);
  await source.close();
  expect(isOver).toBe(true);
  await pull;
});

test("a name is let go of once by the run that has it", () => {
  const runs = createRuns();
  const first = runs.start("a");
  first.end();
  const second = runs.start("a");
  first.end();
  expect(runs.cancel("a")).toBe(true);
  expect(second.signal.aborted).toBe(true);
});

test("a result closed while its next rows are on their way ends the request", async () => {
  const { server, run } = await connected({
    interrupt: ({ operation }) => (operation === "more" ? "silent" : undefined),
  });
  const { results } = await run("a");
  const reading = resultOf({ results } as never).catch(() => undefined);
  await arrived(server, "more");
  await results[0]!.close();
  await reading;
  expect(server.count("more")).toBe(1);
});
