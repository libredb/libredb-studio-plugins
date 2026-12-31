/**
 * What ends a statement early: a cancel, a time that runs out, a caller that goes and a close. What counts is what the
 * server still holds afterwards, and "stopped" is said only where Dremio says so or nothing was sent. A stopped write
 * can have made its change, so it is told with that.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { TIMES } from "../../src/wait";
import { type Interruption, type Recorded, refusal as refusedWith, type Script } from "../helpers/fake-dremio";
import {
  counted,
  LIMIT,
  NUMBERS,
  numbers,
  refusal,
  type Statements,
  statements,
  type StatementsOptions,
} from "../helpers/statements";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});
const LONG: Script = { ms: 600_000 };
async function on(options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements({ script: () => LONG, ...options });
  cleanups.push(() => made.close());
  return made;
}
async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- until it holds.
  while (!holds()) await Bun.sleep(2);
}
const only = (operation: string, what: Interruption) => (request: Recorded) =>
  request.operation === operation ? what : undefined;
const idOf = ({ server }: Statements): string => [...server.jobs.keys()][0] as string;

const MAY_BE_MADE = "A change can have been made all the same. Look at the table before you run it again.";
const STOPPED = "Dremio stopped the statement.";
const NEVER_SENT = "The statement was cancelled before it was sent. Nothing was run.";
const WRITE = "UPDATE t SET a = 1";

/** The ways Studio ends a run: its cancel call, the signal of the call that runs it, and both in either order. */
const ORDERS: Readonly<Record<string, (made: Statements, stop: AbortController) => Promise<boolean | undefined>>> = {
  "the cancel alone": ({ session }) => session.runs.cancel("a"),
  "the signal alone": async (_, stop) => {
    stop.abort();
    return undefined;
  },
  "the cancel, then the signal": ({ session }, stop) => {
    const cancelled = session.runs.cancel("a");
    stop.abort();
    return cancelled;
  },
  "the signal, then the cancel": ({ session }, stop) => {
    stop.abort();
    return session.runs.cancel("a");
  },
};

describe("a stop at any moment of a run, 20 ms from the server", () => {
  for (const [order, stopWith] of Object.entries(ORDERS)) {
    for (const [statement, script] of [
      ["SELECT 1", LONG],
      [WRITE, { ...LONG, changesAnyway: true }],
    ] as const) {
      test(`${order}: ${statement}`, async () => {
        const sentOf: number[] = await Promise.all(
          Array.from({ length: 20 }, async (_, nth) => {
            const made = await on({ latencyMs: 20, script: () => script, token: nth % 2 === 0 });
            const stop = new AbortController();
            const run = refusal(made.run(statement, { runId: "a", signal: stop.signal }));
            await Bun.sleep(nth * 12);
            const cancelled = await stopWith(made, stop);
            const { kind, message } = await run;
            const sent = made.server.count("start");
            const stopped = statement === WRITE ? `${STOPPED} ${MAY_BE_MADE}` : STOPPED;
            expect([kind, message]).toEqual(["cancelled", sent === 0 ? NEVER_SENT : stopped]);
            if (order !== "the signal alone") expect(cancelled).toBe(true);
            expect(made.server.states()).toEqual(sent === 0 ? [] : ["CANCELED"]);
            expect(made.server.count("cancel")).toBe(sent);
            // Nothing goes on behind the answer.
            const asked = made.server.count("job");
            await Bun.sleep(300);
            expect(made.server.count("job")).toBe(asked);
            return sent;
          }),
        );
        expect(sentOf.filter((sent) => sent === 1).length).toBeGreaterThan(10);
      });
    }
  }
});

test("a stop Dremio takes and does nothing with is not told as one", async () => {
  await Promise.all(
    Object.entries(ORDERS).map(async ([order, stopWith]) => {
      const made = await on({ script: () => ({ ...LONG, deaf: true }), times: { endMs: 500 } });
      const stop = new AbortController();
      const run = refusal(made.run(WRITE, { runId: "a", signal: stop.signal }));
      await until(() => made.server.count("job") > 0);
      const cancelled = await stopWith(made, stop);
      const { kind, message } = await run;
      expect([order, kind, message]).toEqual([
        order,
        "query",
        `Dremio has not confirmed the stop. The statement may still run. Its job is ${idOf(made)}.`,
      ]);
      expect(cancelled === true).toBe(false);
      expect(made.server.count("cancel")).toBe(1);
      expect(made.server.states()).toEqual(["RUNNING"]);
    }),
  );
});

describe("a cancel", () => {
  test("of one run touches no other", async () => {
    const made = await on();
    const [one, two] = ["one", "two"].map((runId) => refusal(made.run(`SELECT '${runId}'`, { runId })));
    await until(() => made.server.jobs.size === 2 && made.server.count("job") > 2);
    expect(await made.session.runs.cancel("one")).toBe(true);
    await one;
    const states = [...made.server.jobs.values()].map(({ sql }, at) => [sql, made.server.states()[at]]);
    expect(Object.fromEntries(states)).toEqual({ "SELECT 'one'": "CANCELED", "SELECT 'two'": "RUNNING" });
    expect(await made.session.runs.cancel("two")).toBe(true);
    await two;
    expect(await made.session.runs.cancel("unknown")).toBe(false);
  });

  test("while the start is out waits for its answer and stops what it made", async () => {
    const gate = Promise.withResolvers<undefined>();
    const made = await on({ interrupt: ({ operation }) => (operation === "start" ? gate.promise : undefined) });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("start") === 1);
    const cancelled = made.session.runs.cancel("a");
    await Bun.sleep(50);
    expect(made.server.count("cancel")).toBe(0);
    gate.resolve(undefined);
    expect(await cancelled).toBe(true);
    expect((await run).message).toBe(STOPPED);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("while the start is out and its answer is lost says that the statement may run", async () => {
    const gate = Promise.withResolvers<"lost-after">();
    const made = await on({ interrupt: ({ operation }) => (operation === "start" ? gate.promise : undefined) });
    const run = refusal(made.run(WRITE, { runId: "a" }));
    await until(() => made.server.count("start") === 1);
    const cancelled = made.session.runs.cancel("a");
    gate.resolve("lost-after");
    expect(await cancelled).toBe(false);
    const { kind, message } = await run;
    expect(kind).toBe("connection");
    expect(message).toContain("the statement may be running or done");
    expect(made.server.asked()).toEqual(["start"]);
  });

  test("while the login is out sends no start", async () => {
    const gate = Promise.withResolvers<undefined>();
    const made = await on({
      token: false,
      interrupt: ({ operation }) => (operation === "login" ? gate.promise : undefined),
    });
    const run = refusal(made.run(WRITE, { runId: "a" }));
    await until(() => made.server.count("login") === 1);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).message).toBe(NEVER_SENT);
    gate.resolve(undefined);
    await Bun.sleep(30);
    expect(made.server.asked()).toEqual(["login"]);
  });

  test.each([
    ["lost", 2],
    ["lost-after", 1],
  ] as const)("whose answer is %s finds the end it made", async (how, cancels) => {
    const made = await on({
      interrupt: ({ operation }, nth) => (operation === "cancel" && nth === 1 ? how : undefined),
    });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("job") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).message).toBe(STOPPED);
    expect(made.server.count("cancel")).toBe(cancels);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("that is refused says that the statement may still run", async () => {
    const made = await on({ interrupt: only("cancel", refusedWith(403, "no")), times: { endMs: 300 } });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("job") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect((await run).message).toContain(`The statement may still run. Its job is ${idOf(made)}.`);
    expect(made.server.count("cancel")).toBe(1);
  });

  test.each([
    ["SELECT 1", { columns: NUMBERS, rows: numbers(1) }, "The statement had already ended when the stop arrived."],
    [WRITE, counted("Rows Updated", 1), "The statement had already ended when the stop arrived. What it wrote stays."],
  ])("that comes when the statement had ended says so beside its answer: %s", async (statement, script, words) => {
    const made = await on({
      script: () => ({ ms: 60_000, ...script }),
      interrupt: ({ operation }) => {
        // The job ends while the stop is on its way.
        if (operation === "cancel") for (const job of made.server.jobs.values()) job.over = "COMPLETED";
        return undefined;
      },
    });
    const run = made.run(statement, { runId: "a" });
    await until(() => made.server.count("job") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    const { rows, warnings } = await run;
    expect(rows).toHaveLength(1);
    expect(warnings).toEqual([words]);
    expect(made.server.changes()).toEqual([true]);
  });

  test("while the rows are read asks for no more of them and stops no job", async () => {
    const made = await on({ script: () => ({ columns: NUMBERS, rows: numbers(1_200) }) });
    const { results } = await made.start("SELECT 1", { runId: "a", page: { unlimited: true } });
    expect((await results[0]!.next(LIMIT)).rows).toHaveLength(500);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect(await refusal(results[0]!.next(LIMIT))).toMatchObject({
      kind: "cancelled",
      message: "The statement had ended; the rest of its rows was not read.",
    });
    await results[0]!.close();
    expect(made.server.count("cancel")).toBe(0);
    expect(await made.session.runs.cancel("a")).toBe(false);
  });

  test("while the answer of a write is read says that what it wrote stays", async () => {
    const gate = Promise.withResolvers<undefined>();
    const made = await on({
      script: () => counted("Rows Updated", 1),
      interrupt: ({ operation }) => (operation === "results" ? gate.promise : undefined),
    });
    const run = refusal(made.run(WRITE, { runId: "a" }));
    await until(() => made.server.count("results") === 1);
    await made.session.runs.cancel("a");
    expect((await run).message).toBe(
      "The statement had ended; the rest of its rows was not read. What it wrote stays.",
    );
    gate.resolve(undefined);
  });

  test("finds a socket while calls of the tree hang", async () => {
    const made = await on({ interrupt: only("top", "silent-after") });
    const gone = new AbortController();
    const bounds = { signal: gone.signal, deadline: Date.now() + 20_000 };
    const hanging = Array.from({ length: 6 }, () => refusal(made.session.client.send({ operation: "top" }, bounds)));
    await until(() => made.server.count("top") === 3);
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("job") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    await run;
    gone.abort();
    await Promise.all(hanging);
  });
});

describe("a cancel of what somebody else ended", () => {
  test("is not confirmed, and Dremio's own reason is said", async () => {
    const made = await on({
      script: () => ({ ...LONG, cancellationReason: "Query was cancelled by the queue" }),
      interrupt: ({ operation }) => {
        // The other's stop arrives while this one is on its way, so Dremio refuses this one.
        if (operation === "cancel") for (const job of made.server.jobs.values()) job.over = "CANCELED";
        return undefined;
      },
    });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("job") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect((await run).message).toBe(`${STOPPED} Query was cancelled by the queue.`);
  });
});

test("a cancel that comes once the signal has ended the run says that Dremio stopped it", async () => {
  const made = await on();
  const stop = new AbortController();
  const run = refusal(made.run("SELECT 1", { runId: "a", signal: stop.signal }));
  await until(() => made.server.count("job") > 0);
  stop.abort();
  await run;
  expect(await made.session.runs.cancel("a")).toBe(true);
});

test("the first cause of a stop stays", async () => {
  const made = await on({ script: () => ({ ...LONG, stopMs: 200 }), statementTimeoutMs: 100 });
  const run = refusal(made.run("SELECT 1", { runId: "a" }));
  await until(() => made.server.count("cancel") > 0);
  await made.session.runs.cancel("a");
  expect((await run).kind).toBe("timeout");
});

test("questions that are lost here and there over a long write do not stop it", async () => {
  const made = await on({
    script: () => ({ ms: 400, ...counted("Rows Updated", 1) }),
    times: { pollPausesMs: Array(100).fill(5) },
    interrupt: ({ operation }, nth) => (operation === "job" && nth % 2 === 1 ? { status: 500, body: "" } : undefined),
  });
  expect((await made.run(WRITE)).rowCount).toBe(1);
  expect(made.server.count("job")).toBeGreaterThan(12);
  expect(made.server.count("cancel")).toBe(0);
});

describe("a stop in the last moment of a time", () => {
  test.each(["the statement", "its rows"])("is told as a stop and not as the time: %s", async (what) => {
    const isRows = what === "its rows";
    for (const how of ["cancel", "signal"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on({
        script: () => (isRows ? { columns: NUMBERS, rows: numbers(1) } : LONG),
        interrupt: only("results", "silent-after"),
      });
      const stop = new AbortController();
      const run = refusal(made.run("SELECT 1", { runId: "a", signal: stop.signal, deadlineMs: 400 }));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await Bun.sleep(370);
      if (how === "cancel") void made.session.runs.cancel("a");
      else stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect([how, await run]).toMatchObject([
        how,
        {
          kind: "cancelled",
          message: isRows ? "The statement had ended; the rest of its rows was not read." : STOPPED,
        },
      ]);
    }
  });

  test("that is the end of the time itself is told as the time", async () => {
    const made = await on({ script: () => LONG });
    const signal = AbortSignal.timeout(300);
    expect((await refusal(made.run("SELECT 1", { signal, deadlineMs: 320 }))).message).toBe(
      `The statement did not end within its time. ${STOPPED}`,
    );
  });

  test("a part that hangs while there is time left is not told as the time", async () => {
    const made = await on({
      script: () => ({ columns: NUMBERS, rows: numbers(1) }),
      interrupt: only("results", "silent-after"),
      times: { requestMs: 100, repeatPausesMs: [] },
    });
    expect(await refusal(made.run("SELECT 1", { deadlineMs: 2_000 }))).toMatchObject({
      kind: "timeout",
      message: "Dremio did not answer within 1 second.",
    });
  });
});

test("the waits of the published package", () => {
  expect(TIMES).toEqual({
    requestMs: 30_000,
    repeatPausesMs: [250, 500, 1_000],
    logoutMs: 2_000,
    pollPausesMs: [100, 200, 400, 800],
    // Less than the ten seconds Studio waits beyond a statement's own time.
    endMs: 9_000,
  });
});

describe("a time that runs out", () => {
  test("while the start is out waits for its answer and stops what it made", async () => {
    const gate = Promise.withResolvers<undefined>();
    const made = await on({ interrupt: ({ operation }) => (operation === "start" ? gate.promise : undefined) });
    const run = refusal(made.run(WRITE, { deadlineMs: 100 }));
    await Bun.sleep(200);
    gate.resolve(undefined);
    const { kind, message } = await run;
    expect([kind, message]).toEqual([
      "timeout",
      `The statement did not end within its time. ${STOPPED} ${MAY_BE_MADE}`,
    ]);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test.each([
    ["SELECT 1", ""],
    [WRITE, " What it wrote stays."],
  ])("while the rows are read is named, and a write is said to stay: %s", async (statement, end) => {
    const options = { script: () => counted("Rows Updated", 1), interrupt: only("results", "silent-after") };
    const held = "The statement had ended; its rows were not read within";
    const own = refusal((await on({ ...options, statementTimeoutMs: 600 })).run(statement));
    const signal = AbortSignal.timeout(600);
    const callers = refusal((await on(options)).run(statement, { signal, deadlineMs: 600 }));
    expect(await own).toMatchObject({
      kind: "timeout",
      message: `${held} the connection's query timeout of 1 s. Raise Query Timeout (ms) on the connection to allow longer ones.${end}`,
    });
    expect(await callers).toMatchObject({ kind: "timeout", message: `${held} its time.${end}` });
  });

  test("while later rows are read is named too", async () => {
    const made = await on({
      script: () => ({ columns: NUMBERS, rows: numbers(600) }),
      interrupt: ({ operation }, nth) => (operation === "results" && nth === 2 ? "silent-after" : undefined),
    });
    const { results } = await made.start("SELECT 1", { page: { unlimited: true }, deadlineMs: 500 });
    await results[0]!.next(LIMIT);
    expect(await refusal(results[0]!.next(LIMIT))).toMatchObject({
      kind: "timeout",
      message: "The statement had ended; its rows were not read within its time.",
    });
    await results[0]!.close();
  });

  test("stops the statement and is said to be a time", async () => {
    const made = await on({ statementTimeoutMs: 1_000 });
    const { kind, message } = await refusal(made.run(WRITE));
    expect(kind).toBe("timeout");
    expect(message).toBe(
      `The statement did not end within the connection's query timeout of 1 s. Raise Query Timeout (ms) on the connection to allow longer ones. ${STOPPED} ${MAY_BE_MADE}`,
    );
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("of the call that runs it does the same", async () => {
    const made = await on({ script: () => ({ ...LONG, state: "QUEUED" }) });
    const { kind, message } = await refusal(made.run("SELECT 1", { deadlineMs: 300 }));
    expect([kind, message]).toEqual(["timeout", `The statement did not end within its time. ${STOPPED}`]);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("behind the end of a write says that what it wrote stays", async () => {
    const made = await on({ script: () => ({ ms: 260, ...counted("Rows Updated", 1) }) });
    const { kind, message } = await refusal(made.run(WRITE, { deadlineMs: 280 }));
    expect(kind).toBe("timeout");
    expect(message).toEndWith("The statement had already ended when the stop arrived. What it wrote stays.");
    expect(made.server.changes()).toEqual([true]);
  });
});

test("a connection that is lost for good stops the statement and is said to be lost", async () => {
  const made = await on({
    times: { pollPausesMs: [1, 1, 1, 1, 1] },
    interrupt: ({ operation }) =>
      operation === "job" && made.server.count("cancel") === 0 ? { status: 500, body: "" } : undefined,
  });
  const { kind, message } = await refusal(made.run(WRITE));
  expect(kind).toBe("connection");
  expect(message).toStartWith("The connection to Dremio was lost while the statement ran.");
  expect(message).toEndWith(`${STOPPED} ${MAY_BE_MADE}`);
  expect(made.server.states()).toEqual(["CANCELED"]);
  expect(made.server.count("start")).toBe(1);
});

test("a job Dremio no longer holds is not told as ended", async () => {
  const made = await on({ interrupt: only("job", refusedWith(404, "gone")) });
  expect((await refusal(made.run(WRITE))).message).toBe(
    `Dremio no longer holds this job. It keeps results for one day. Dremio has not confirmed the stop. The statement may still run. Its job is ${idOf(made)}.`,
  );
});

test("a close stops each statement that is out and admits no other", async () => {
  const made = await on({ latencyMs: 20 });
  const runs = ["a", "b", "c"].map((runId) => refusal(made.run("SELECT 1", { runId })));
  await Bun.sleep(10);
  await made.session.runs.close();
  for (const { kind } of await Promise.all(runs)) expect(kind).toBe("cancelled");
  for (const state of made.server.states()) expect(state).toBe("CANCELED");
  expect((await refusal(made.run("SELECT 1"))).message).toBe("The connection was closed. Nothing was sent.");
});

test("a run leaves no name, no timer and no listener behind", async () => {
  const made = await on({ script: () => ({ columns: NUMBERS, rows: numbers(1) }) });
  const stop = new AbortController();
  // oxlint-disable-next-line no-await-in-loop -- one after the other, as each takes the name of the one before.
  for (let nth = 0; nth < 5; nth += 1) await made.run("SELECT 1", { runId: "a", signal: stop.signal });
  const asked = made.server.requests.length;
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  stop.abort();
  expect(await made.session.runs.cancel("a")).toBe(false);
  await Bun.sleep(50);
  expect(made.server.requests).toHaveLength(asked);
});

test("a run that failed frees its name", async () => {
  const made = await on({ script: () => ({ end: "FAILED", error: "no such table" }) });
  for (let nth = 0; nth < 2; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as the second takes the name of the first.
    expect((await refusal(made.run("SELECT 1", { runId: "a" }))).message).toBe("no such table");
  }
});

test("the time of a statement that has ended does not end the reading of its rows", async () => {
  const made = await on({ statementTimeoutMs: 300, script: () => ({ columns: NUMBERS, rows: numbers(600) }) });
  const { results } = await made.start("SELECT 1", { page: { unlimited: true } });
  await Bun.sleep(400);
  expect((await results[0]!.next(LIMIT)).rows).toHaveLength(500);
  expect((await results[0]!.next(LIMIT)).rows).toHaveLength(100);
  await results[0]!.close();
});
