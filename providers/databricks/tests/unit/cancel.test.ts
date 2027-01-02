/**
 * What ends a statement early: a cancel, a time that runs out, a caller that goes and a close. What counts is what the
 * server still holds afterwards, since that is what is billed, and "cancelled" is said only where Databricks says so
 * or nothing was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { Interruption, Recorded, Script } from "../helpers/fake-databricks";
import { refusal as refusedWith } from "../helpers/fake-databricks";
import {
  LIMIT,
  NUMBERS,
  numbers,
  refusal,
  type Statements,
  statements,
  type StatementsOptions,
} from "../helpers/statements";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const LONG: Script = { ms: 600_000 };
async function on(options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements({ script: () => LONG, ...options });
  cleanups.push(() => made.close());
  return made;
}
async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  while (!holds()) await Bun.sleep(2);
}
const only = (operation: string, what: Interruption) => (request: Recorded) =>
  request.operation === operation ? what : undefined;
const CANCELLED = "The statement was cancelled. The warehouse goes on until it stops by itself.";
const NEVER_SENT = "The statement was cancelled before it was sent. Nothing was started.";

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
    for (const readOnly of [false, true]) {
      test(`${order}${readOnly ? ", with the tokens of a principal" : ""}`, async () => {
        const seen: { readonly sent: number }[] = await Promise.all(
          Array.from({ length: 24 }, async (_, nth) => {
            const made = await on({ latencyMs: 20, readOnly, principal: readOnly });
            const stop = new AbortController();
            const run = refusal(made.run("SELECT 1", { runId: "a", signal: stop.signal }));
            // Half of the stops are counted from the call, and half from the start the server took, however slow it came.
            if (nth >= 12) await until(() => made.server.count("start") > 0);
            await Bun.sleep((nth % 12) * 12);
            const cancelled = await stopWith(made, stop);
            const { kind, message } = await run;
            const sent = made.server.count("start");
            expect([kind, message]).toEqual(["cancelled", sent === 0 ? NEVER_SENT : CANCELLED]);
            if (order !== "the signal alone") expect(cancelled).toBe(true);
            expect(made.server.states()).toEqual(sent === 0 ? [] : ["CANCELED"]);
            expect(made.server.count("cancel")).toBe(sent);
            // Nothing goes on behind the answer.
            const ofStatements = () => made.server.asked().filter((operation) => operation !== "token").length;
            const asked = ofStatements();
            await Bun.sleep(300);
            expect(ofStatements()).toBe(asked);
            return { sent };
          }),
        );
        expect(seen.filter(({ sent }) => sent === 1).length).toBeGreaterThan(10);
      });
    }
  }

  test("a stop the server takes and does nothing with is not told as one", async () => {
    await Promise.all(
      Object.entries(ORDERS).map(async ([order, stopWith]) => {
        const made = await on({ latencyMs: 20, script: () => ({ ...LONG, deaf: true }) });
        const stop = new AbortController();
        const run = refusal(made.run("SELECT 1", { runId: "a", signal: stop.signal }));
        await until(() => made.server.count("status") > 0);
        const cancelled = await stopWith(made, stop);
        const { kind, message } = await run;
        const [id] = [...made.server.statements.keys()];
        expect([order, kind, message]).toEqual([
          order,
          "query",
          `Databricks has not confirmed the stop. The statement may still run and be billed. Its id is ${id}.`,
        ]);
        expect(cancelled === true).toBe(false);
        expect(made.server.count("cancel")).toBe(1);
        expect(made.server.states()).toEqual(["RUNNING"]);
      }),
    );
  }, 20_000);
});

describe("a cancel", () => {
  test("of one run touches no other", async () => {
    const made = await on();
    const [one, two] = ["one", "two"].map((runId) => refusal(made.run(`SELECT '${runId}'`, { runId })));
    await until(() => made.server.count("status") > 2);
    expect(await made.session.runs.cancel("one")).toBe(true);
    await one;
    const states = Object.fromEntries(
      [...made.server.statements.values()].map(({ sql }, at) => [sql, made.server.states()[at]]),
    );
    expect(states).toEqual({ "SELECT 'one'": "CANCELED", "SELECT 'two'": "RUNNING" });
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
    expect((await run).message).toBe(CANCELLED);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("while the start is out and its answer is lost says that the statement may run", async () => {
    const gate = Promise.withResolvers<"lost-after">();
    const made = await on({ interrupt: ({ operation }) => (operation === "start" ? gate.promise : undefined) });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("start") === 1);
    const cancelled = made.session.runs.cancel("a");
    gate.resolve("lost-after");
    expect(await cancelled).toBe(false);
    const { kind, message } = await run;
    expect(kind).toBe("connection");
    expect(message).toContain("may be running and billed");
    expect(made.server.asked()).toEqual(["start"]);
  });

  test("while the start waits behind a 429 sends no start", async () => {
    const made = await on({ interrupt: only("start", refusedWith(429, "REQUEST_LIMIT_EXCEEDED", "x")) });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("start") === 1);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).message).toBe(NEVER_SENT);
    expect(made.server.count("start")).toBe(1);
  });

  test("whose answer is lost is sent again, and an end it found is its own", async () => {
    for (const how of ["lost", "lost-after"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on({
        interrupt: ({ operation }, nth) => (operation === "cancel" && nth === 1 ? how : undefined),
      });
      const run = refusal(made.run("SELECT 1", { runId: "a" }));
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await until(() => made.server.count("status") > 0);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect(await made.session.runs.cancel("a")).toBe(true);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await run).message).toBe(CANCELLED);
      expect(made.server.count("cancel")).toBe(how === "lost" ? 2 : 1);
      expect(made.server.states()).toEqual(["CANCELED"]);
    }
  });

  test("that is refused says that the statement goes on", async () => {
    const made = await on({ interrupt: only("cancel", refusedWith(403, "PERMISSION_DENIED", "no")) });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("status") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    const [id] = [...made.server.statements.keys()];
    expect((await run).message).toBe(
      `Databricks refused to stop the statement with this token, so it goes on and is billed. Its id is ${id}.`,
    );
    expect(made.server.count("cancel")).toBe(1);
  });

  test("that comes when the statement had ended says so beside its rows", async () => {
    const made = await on({
      script: () => ({ ms: 600, columns: NUMBERS, chunks: [numbers(3)], deaf: true }),
    });
    const run = made.run("SELECT 1", { runId: "a" });
    await until(() => made.server.count("status") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    const { rows, warnings } = await run;
    expect(rows).toHaveLength(3);
    expect(warnings).toEqual(["The statement had already ended when the stop arrived. What it wrote stays."]);
  });

  test("while the rows are read asks for no more of them and ends no statement", async () => {
    const made = await on({ script: () => ({ columns: NUMBERS, chunks: [numbers(1), numbers(1, 2), numbers(1, 3)] }) });
    const { results } = await made.start("SELECT 1", { runId: "a" });
    const limit = { maxRows: 1, maxBytes: 1_000, measure: () => 1 };
    expect((await results[0]!.next(limit)).rows).toEqual([[1]]);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect(await refusal(results[0]!.next(limit))).toMatchObject({
      kind: "cancelled",
      message: "The statement had ended; the rest of its rows was not read.",
    });
    await results[0]!.close();
    expect(made.server.count("cancel")).toBe(0);
    expect(await made.session.runs.cancel("a")).toBe(false);
  });

  test("finds a socket while calls of the tree hang", async () => {
    const made = await on({ interrupt: only("tables", "silent-after") });
    const gone = new AbortController();
    const bounds = { signal: gone.signal, deadline: Date.now() + 20_000 };
    const hanging = Array.from({ length: 6 }, () => refusal(made.session.client.send({ operation: "tables" }, bounds)));
    await until(() => made.server.count("tables") > 3);
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("status") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    await run;
    gone.abort();
    await Promise.all(hanging);
  });
});

describe("a state the token may not read", () => {
  const unread = refusedWith(403, "PERMISSION_DENIED", "Provided token does not have required scopes");
  for (const principal of [false, true]) {
    const who = principal ? "a principal" : "a typed token";
    test(`ends the run with one stop, by the token that started it: ${who}`, async () => {
      const made = await on({ principal, readOnly: true, restrictedAsks: true, interrupt: only("status", unread) });
      const { kind, message } = await refusal(made.run("SELECT 1"));
      const [statement] = [...made.server.statements.values()];
      expect(kind).toBe("permission");
      expect(message).toStartWith("This token may not read a statement's state. It takes the scope sql.");
      expect(message).toEndWith(
        `Databricks took the stop, and this token may not read what became of the statement. Its id is ${statement?.id}.`,
      );
      expect(made.server.count("cancel")).toBe(1);
      const stop = made.server.requests.find(({ operation }) => operation === "cancel");
      expect(stop?.token).toBe(statement?.token as string);
      expect(made.server.states()).toEqual(["CANCELED"]);
    });
  }

  test("and a stop that is refused or lost says that the statement goes on, or may", async () => {
    for (const [what, words] of [
      [unread, "Databricks refused to stop the statement with this token, so it goes on and is billed."],
      ["lost", "Databricks has not answered the stop, so the statement may still run and be billed."],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const made = await on({
        interrupt: ({ operation }) => (operation === "status" ? unread : operation === "cancel" ? what : undefined),
      });
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { message } = await refusal(made.run("SELECT 1"));
      expect(message).toContain(words);
      expect(message).toEndWith(`Its id is ${[...made.server.statements.keys()][0]}.`);
      expect(made.server.count("cancel")).toBe(1);
      expect(made.server.states()).toEqual(["RUNNING"]);
    }
  });

  test("found by a cancel sends no second stop where the first was taken", async () => {
    let stopped = false;
    const made = await on({
      interrupt: ({ operation }) => {
        if (operation === "cancel") stopped = true;
        return operation === "status" && stopped ? unread : undefined;
      },
    });
    const run = refusal(made.run("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("status") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect((await run).message).toStartWith("Databricks took the stop, and this token may not read");
    expect(made.server.count("cancel")).toBe(1);
  });
});

describe("a time that runs out", () => {
  test("stops the statement and is said to be a time", async () => {
    const made = await on({ statementTimeoutMs: 1_000 });
    expect(await refusal(made.run("SELECT 1"))).toMatchObject({
      kind: "timeout",
      message:
        "The statement did not end within the connection's query timeout of 1 s. Raise Query Timeout (ms) on the connection to allow longer ones. The statement was stopped. The warehouse goes on until it stops by itself.",
    });
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("while the warehouse still starts says so", async () => {
    const made = await on({ statementTimeoutMs: 1_000, script: () => ({ ...LONG, pending: true }) });
    const { kind, message } = await refusal(made.run("SELECT 1"));
    expect(kind).toBe("timeout");
    expect(message).toContain(
      "timeout of 1 s. The warehouse may still have been starting. Raise Query Timeout (ms) on the connection. The statement was stopped.",
    );
    expect(made.server.states()).toEqual(["CANCELED"]);
  });

  test("of the call that runs it does the same", async () => {
    const made = await on();
    const { kind, message } = await refusal(made.run("SELECT 1", { deadlineMs: 300 }));
    expect([kind, message]).toEqual([
      "timeout",
      expect.stringContaining("The statement did not end within its time. The statement was stopped."),
    ]);
    expect(made.server.states()).toEqual(["CANCELED"]);
  });
});

describe("a failure is no stop", () => {
  test("a connection that is lost for good stops the statement and is said to be lost", async () => {
    let down = false;
    const made = await on({
      interrupt: ({ operation }, nth) => {
        down = operation === "status" && nth <= 5;
        return down ? "lost" : undefined;
      },
    });
    const { kind, message } = await refusal(made.run("SELECT 1"));
    expect(kind).toBe("connection");
    expect(message).toStartWith("The connection to Databricks was lost while the statement ran.");
    expect(message).toEndWith("The statement was stopped. The warehouse goes on until it stops by itself.");
    expect(made.server.states()).toEqual(["CANCELED"]);
    expect(made.server.count("start")).toBe(1);
  }, 15_000);
});

describe("a close", () => {
  test("stops each statement that is out and admits no other", async () => {
    const made = await on({ latencyMs: 20 });
    const runs = ["a", "b", "c"].map((runId) => refusal(made.run("SELECT 1", { runId })));
    await Bun.sleep(10);
    await made.session.runs.close();
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
    for (const run of runs) expect((await run).kind).toBe("cancelled");
    for (const state of made.server.states()) expect(state).toBe("CANCELED");
    expect((await refusal(made.run("SELECT 1"))).message).toBe("The connection was closed. Nothing was sent.");
  });
});

test("a run leaves no name, no timer and no listener behind", async () => {
  const made = await on({ script: () => ({ columns: NUMBERS, chunks: [numbers(1)] }) });
  const stop = new AbortController();
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (let nth = 0; nth < 5; nth += 1) await made.run("SELECT 1", { runId: "a", signal: stop.signal });
  const asked = made.server.requests.length;
  stop.abort();
  expect(await made.session.runs.cancel("a")).toBe(false);
  await Bun.sleep(50);
  expect(made.server.requests).toHaveLength(asked);
});

test("a run that failed frees its name", async () => {
  const made = await on({ script: () => ({ end: "FAILED", error: { message: "no such table" } }) });
  for (let nth = 0; nth < 2; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as the second takes the name of the first.
    expect((await refusal(made.run("SELECT 1", { runId: "a" }))).message).toContain("no such table");
  }
});

test("the time of a statement that has ended does not end the reading of its rows", async () => {
  const script = { columns: NUMBERS, chunks: [numbers(1), numbers(1, 2)] };
  const made = await on({ statementTimeoutMs: 300, script: () => script });
  const stop = new AbortController();
  const [source] = (await made.start("SELECT 1", { signal: stop.signal })).results;
  if (source === undefined) throw new Error("the run answered no result");
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  await Bun.sleep(400);
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
    const batch = await source.next(LIMIT);
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  await source.close();
  expect(rows).toEqual([[1], [2]]);
});
