/**
 * What ends a statement early: a cancel, a time that runs out, a caller that goes and a close. "Cancelled" is said only
 * where Athena says so or nothing was sent, a stop names its own run's id, and every wait for it is bounded.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { firstAnswers, type Script } from "../helpers/fake-athena";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { NUMBERS, numbers, refusal, type Statements, statements, type StatementsOptions } from "../helpers/statements";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const LONG: Script = { polls: 999, columns: NUMBERS, rows: numbers(3), scanned: 2_048 };
async function on(options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements({ script: () => LONG, ...options });
  cleanups.push(() => made.close());
  return made;
}
async function until(holds: () => boolean): Promise<void> {
  while (!holds()) await Bun.sleep(5);
}
const stops = ({ server }: Statements) =>
  server.requests
    .filter(({ operation }) => operation === "StopQueryExecution")
    .map(({ body }) => body.QueryExecutionId);
const UNCONFIRMED = "Athena has not confirmed that the statement stopped. It may still run and be billed. Its id is ";

/** Holds the answer of the first request of `operation` until it is let go, its work done. */
function holding(
  { server }: Statements,
  operation: string,
): { readonly arrived: () => boolean; readonly go: () => void } {
  let arrived = false;
  const gate = Promise.withResolvers<void>();
  const before = server.answers[operation] as (...given: Parameters<Extract<Handler, (...a: never[]) => unknown>>) => {
    readonly body: unknown;
  };
  firstAnswers(server, operation, (request, response) => {
    arrived = true;
    const { body } = before(request, response);
    gate.promise.then(() => response.end(JSON.stringify(body))).catch(() => undefined);
    return undefined;
  });
  return { arrived: () => arrived, go: () => gate.resolve() };
}

describe("a cancel", () => {
  test("of a running statement stops that one alone, and says what it had scanned", async () => {
    const made = await on();
    const [one, two] = ["one", "two"].map((runId) => refusal(made.start(`SELECT '${runId}'`, { runId })));
    await until(() => made.server.executions.size === 2 && made.server.count("GetQueryExecution") > 2);
    expect(await made.session.runs.cancel("one")).toBe(true);
    expect(await one).toMatchObject({
      kind: "cancelled",
      message:
        "The statement was cancelled. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
    });
    const [first, second] = [...made.server.executions.values()].sort((a, b) => a.query.localeCompare(b.query));
    expect(stops(made)).toEqual([first?.id]);
    expect(second?.state).toBe("RUNNING");
    expect(await made.session.runs.cancel("two")).toBe(true);
    await two;
    // Asked again behind its end, it is still the statement a cancel ended, and nothing more is sent.
    const sent = made.server.requests.length;
    expect(await made.session.runs.cancel("two")).toBe(true);
    expect(made.server.requests).toHaveLength(sent);
  });

  test("before the start is sent sends nothing", async () => {
    const made = await on();
    // Every socket a statement may take is taken, so the start waits for one.
    const held = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    let taken = 0;
    made.server.answers.GetQueryExecution = (_request, response) => {
      const { promise } = held[taken++]!;
      promise.then(() => response.end("{}")).catch(() => undefined);
      return undefined;
    };
    const bounds = { signal: new AbortController().signal, deadline: Date.now() + 20_000 };
    const others = held.map(() => made.session.client.send({ operation: "GetQueryExecution", body: {} }, bounds));
    await until(() => taken === 4);
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await Bun.sleep(20);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect(await run).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent.",
    });
    for (const { resolve } of held) resolve();
    await Promise.all(others);
    expect(made.server.count("StartQueryExecution")).toBe(0);
  });

  test("finds a socket, as the start and the questions do, while calls of the tree hang", async () => {
    const made = await on();
    made.server.answers.ListTableMetadata = () => undefined;
    const gone = new AbortController();
    const bounds = { signal: gone.signal, deadline: Date.now() + 20_000 };
    const hanging = Array.from({ length: 6 }, () =>
      refusal(made.session.client.send({ operation: "ListTableMetadata", body: {} }, bounds)),
    );
    await until(() => made.server.count("ListTableMetadata") > 3);
    const run = refusal(made.start("SELECT 1", { runId: "a", deadlineMs: 5_000 }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).kind).toBe("cancelled");
    expect(stops(made)).toHaveLength(1);
    gone.abort();
    await Promise.all(hanging);
  });

  test("while the start is out waits for its answer and stops what it made", async () => {
    const made = await on();
    const start = holding(made, "StartQueryExecution");
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(start.arrived);
    const cancelled = made.session.runs.cancel("a");
    await Bun.sleep(50);
    expect(stops(made)).toEqual([]);
    start.go();
    expect(await cancelled).toBe(true);
    expect((await run).kind).toBe("cancelled");
    expect(stops(made)).toEqual([...made.server.executions.keys()]);
  });

  test("while the start is out and its answer is lost asks once more under its token, and stops what it made", async () => {
    const made = await on();
    let cancelled: Promise<boolean> | undefined;
    const before = made.server.answers.StartQueryExecution as Extract<Handler, (...given: never[]) => unknown>;
    firstAnswers(made.server, "StartQueryExecution", (request, response) => {
      before(request, response);
      cancelled = made.session.runs.cancel("a");
      response.destroy();
      return undefined;
    });
    await refusal(made.start("SELECT 1", { runId: "a" }));
    expect(await cancelled).toBe(true);
    expect([made.server.count("StartQueryExecution"), made.server.executions.size]).toEqual([2, 1]);
    expect(stops(made)).toEqual([...made.server.executions.keys()]);
  });

  test("whose stop is lost is sent again", async () => {
    const made = await on();
    firstAnswers(made.server, "StopQueryExecution", errorAnswer("InternalServerException", "", 500));
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).kind).toBe("cancelled");
    expect(stops(made)).toHaveLength(2);
  });

  test("whose stop was taken and its answer lost has cancelled the statement", async () => {
    const made = await on();
    made.server.answers.StopQueryExecution = ({ body }, response) => {
      made.server.executions.get(String(body.QueryExecutionId))!.state = "CANCELLED";
      response.destroy();
      return undefined;
    };
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect((await run).kind).toBe("cancelled");
    expect(stops(made)).toHaveLength(1);
  });

  test("between two questions does not wait for the next one", async () => {
    const made = await on();
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    // Behind the fifth question the pause is a whole second.
    await until(() => made.server.count("GetQueryExecution") === 5);
    await Bun.sleep(50);
    const asked = performance.now();
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect(performance.now() - asked).toBeLessThan(700);
    await run;
  });

  test("that comes when the statement had ended is not said to have cancelled it, and its rows are shown", async () => {
    const made = await on();
    made.server.answers.StopQueryExecution = ({ body }) => {
      made.server.executions.get(String(body.QueryExecutionId))!.state = "SUCCEEDED";
      return { body: {} };
    };
    const run = made.run("SELECT 1", { runId: "a" });
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect((await run).rows).toHaveLength(3);
  });

  test("while the rows are read asks for no more of them, and is not said to have cancelled the statement", async () => {
    const made = await on({ script: () => ({ columns: NUMBERS, rows: numbers(2_500), scanned: 2_048 }) });
    const { results } = await made.start("SELECT 1", { runId: "a", page: { unlimited: true } });
    const limit = { maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 };
    expect((await results[0]!.next(limit)).rows).toHaveLength(999);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect(await refusal(results[0]!.next(limit))).toMatchObject({
      kind: "cancelled",
      message:
        "The reading of the result was stopped. The statement had ended. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
    });
    await results[0]!.close();
    expect([made.server.count("GetQueryResults"), stops(made).length]).toEqual([1, 0]);
  });

  test("with a key that may not stop says that the statement goes on", async () => {
    const made = await on();
    made.server.answers.StopQueryExecution = errorAnswer("AccessDeniedException", "no");
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    const [id] = [...made.server.executions.keys()];
    expect(await run).toMatchObject({
      kind: "query",
      message: `This key may not stop statements (athena:StopQueryExecution), so the statement goes on and may be billed. Its id is ${id}.`,
    });
    expect(stops(made)).toHaveLength(1);
  });

  test("with a key that may not stop does not count the end somebody else gave the statement as its own", async () => {
    const made = await on();
    made.server.answers.StopQueryExecution = ({ body }) => {
      made.server.executions.get(String(body.QueryExecutionId))!.state = "CANCELLED";
      return errorAnswer("AccessDeniedException", "no");
    };
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect(await run).toMatchObject({
      kind: "query",
      message:
        "Athena stopped the statement: it states no reason. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
    });
  });

  test("of a name used again answers for the later run, not for the one that was cancelled before it", async () => {
    let script = LONG;
    const made = await on({ script: () => script });
    const first = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    expect(await made.session.runs.cancel("a")).toBe(true);
    await first;
    script = { ...LONG, polls: 0 };
    await made.run("SELECT 1", { runId: "a" });
    expect(await made.session.runs.cancel("a")).toBe(false);
  });

  test("Athena does not confirm answers within ten seconds, and an end that comes later is found behind it", async () => {
    const made = await on({ script: () => ({ ...LONG, deaf: true }) });
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    const started = performance.now();
    expect(await made.session.runs.cancel("a")).toBe(false);
    const [id] = [...made.server.executions.keys()];
    expect(await run).toMatchObject({ kind: "query", message: `${UNCONFIRMED}${id}.` });
    expect(performance.now() - started).toBeLessThan(10_000);
    // What is left goes on behind the answer, and finds the end that comes late.
    const asked = made.server.count("GetQueryExecution");
    made.server.executions.get(id!)!.state = "CANCELLED";
    await made.session.runs.close();
    expect(made.server.count("GetQueryExecution")).toBe(asked + 1);
  }, 20_000);

  test("while the start is never answered answers within ten seconds as well", async () => {
    const made = await on();
    const start = holding(made, "StartQueryExecution");
    const run = refusal(made.start("SELECT 1", { runId: "a" }));
    await until(start.arrived);
    const started = performance.now();
    expect(await made.session.runs.cancel("a")).toBe(false);
    expect((await run).message).toBe(
      "Athena has not answered the start of the statement, so it may be running and billed. Look at the workgroup's recent queries in Athena before you send it again.",
    );
    expect(performance.now() - started).toBeLessThan(10_000);
    // The late answer names the statement, which is stopped although nobody waits for it.
    start.go();
    await made.session.runs.close();
    expect(stops(made)).toEqual([...made.server.executions.keys()]);
  }, 20_000);

  test("of a run nobody started is false", async () => {
    expect(await (await on()).session.runs.cancel("none")).toBe(false);
  });
});

/**
 * Studio's Cancel button ends the call's own signal and sends the cancel behind it, a deadline the same, so the package
 * meets the two in either order and each of them alone.
 */
describe("a stop, whichever way it comes,", () => {
  const ORDERS = [
    ["a cancel alone", ["cancel"]],
    ["an abort and then a cancel", ["abort", "cancel"]],
    ["a cancel and then an abort", ["cancel", "abort"]],
    ["an abort alone", ["abort"]],
  ] as const;

  /** Ends the run `a` in `order`, all in one moment, and answers what each cancel among it says. */
  const stop = (made: Statements, caller: AbortController, order: readonly ("abort" | "cancel")[]) =>
    order.flatMap((way) => {
      if (way === "cancel") return [made.session.runs.cancel("a")];
      caller.abort();
      return [];
    });
  const CONFIRMED = {
    kind: "cancelled",
    message:
      "The statement was cancelled. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
  };

  /** That one stop went out for the one statement there is, and that its end was waited for. */
  function expectStopped(made: Statements): void {
    const [execution, ...more] = [...made.server.executions.values()];
    expect(more).toEqual([]);
    expect(stops(made)).toEqual([execution?.id]);
    expect(execution?.state).toBe("CANCELLED");
    const behind = made.server.asked().slice(made.server.asked().indexOf("StopQueryExecution") + 1);
    expect(behind).toEqual(["GetQueryExecution", "GetQueryExecution", "GetQueryExecution"]);
  }

  test.each(ORDERS)("%s, while the start is out, waits for the id and stops it", async (_what, order) => {
    const [made, caller] = [await on(), new AbortController()];
    const start = holding(made, "StartQueryExecution");
    const run = refusal(made.start("SELECT 1", { runId: "a", signal: caller.signal }));
    await until(start.arrived);
    const cancels = stop(made, caller, order);
    await Bun.sleep(100);
    expect(made.server.asked()).toEqual(["StartQueryExecution"]);
    start.go();
    expect(await Promise.all(cancels)).toEqual(cancels.map(() => true));
    expect(await run).toMatchObject(CONFIRMED);
    expectStopped(made);
  });

  test.each(ORDERS)("%s, while the first question is out, does not wait for its answer", async (_what, order) => {
    const [made, caller] = [await on(), new AbortController()];
    const question = holding(made, "GetQueryExecution");
    const run = refusal(made.start("SELECT 1", { runId: "a", signal: caller.signal }));
    await until(question.arrived);
    const cancels = stop(made, caller, order);
    expect(await Promise.all(cancels)).toEqual(cancels.map(() => true));
    expect(await run).toMatchObject(CONFIRMED);
    expectStopped(made);
    question.go();
  });

  test.each(ORDERS)("%s, while the rows are read, ends the reading and stops nothing", async (_what, order) => {
    const made = await on({ script: () => ({ columns: NUMBERS, rows: numbers(2_500), scanned: 2_048 }) });
    const caller = new AbortController();
    const { results } = await made.start("SELECT 1", {
      runId: "a",
      signal: caller.signal,
      page: { unlimited: true },
    });
    const page = holding(made, "GetQueryResults");
    const limit = { maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 };
    await results[0]!.next(limit);
    const reading = refusal(results[0]!.next(limit));
    await until(page.arrived);
    const cancels = stop(made, caller, order);
    expect(await Promise.all(cancels)).toEqual(cancels.map(() => false));
    expect((await reading).message).toStartWith("The reading of the result was stopped. The statement had ended.");
    await results[0]!.close();
    expect([made.server.count("GetQueryResults"), stops(made)]).toEqual([2, []]);
    page.go();
  });

  test("a cancel that arrives when the abort has ended the run learns what became of it", async () => {
    const [made, caller] = [await on(), new AbortController()];
    const run = refusal(made.start("SELECT 1", { runId: "a", signal: caller.signal }));
    caller.abort();
    expect((await run).message).toBe("The statement was cancelled before it was sent.");
    expect(await made.session.runs.cancel("a")).toBe(true);
    expect(made.server.executions.size).toBe(0);
  });

  test("a run that ended by itself is not one a cancel ended, and only the last stopped ones are kept", async () => {
    const made = await on({ script: () => ({ columns: NUMBERS, rows: [] }) });
    await made.run("SELECT 1", { runId: "whole" });
    expect(await made.session.runs.cancel("whole")).toBe(false);
    for (let at = 0; at < 65; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another, so the first is the oldest.
      await refusal(made.start("SELECT 1", { runId: `r${at}`, signal: AbortSignal.abort() }));
    }
    expect(await made.session.runs.cancel("r0")).toBe(false);
    expect(await made.session.runs.cancel("r1")).toBe(true);
  });
});

describe("a time that runs out", () => {
  test("stops the statement, and says which time and what it had scanned", async () => {
    const made = await on({ statementTimeoutMs: 1_000 });
    expect(await refusal(made.start("SELECT 1"))).toMatchObject({
      kind: "timeout",
      message:
        "The statement did not end within the connection's query timeout of 1 s. Raise Query Timeout (ms) on the connection to allow longer ones. The statement was stopped. It had scanned 2 KB, which is billed unless the workgroup has reserved capacity.",
    });
    expect(stops(made)).toEqual([...made.server.executions.keys()]);
  });

  test("of the call stops it as well", async () => {
    const made = await on();
    const refused = await refusal(made.start("SELECT 1", { deadlineMs: 300 }));
    expect(refused).toMatchObject({ kind: "timeout" });
    expect(refused.message).toStartWith("The statement did not end within its time. The statement was stopped.");
    expect(stops(made)).toHaveLength(1);
  });

  test("while the start is out stops what it made", async () => {
    const made = await on({ statementTimeoutMs: 100 });
    const start = holding(made, "StartQueryExecution");
    const run = refusal(made.start("SELECT 1"));
    await until(start.arrived);
    await Bun.sleep(150);
    start.go();
    expect((await run).kind).toBe("timeout");
    expect(stops(made)).toEqual([...made.server.executions.keys()]);
  });
});

describe("a caller that goes", () => {
  test("stops the statement", async () => {
    const [made, gone] = [await on(), new AbortController()];
    const run = refusal(made.start("SELECT 1", { signal: gone.signal }));
    await until(() => made.server.count("GetQueryExecution") > 0);
    gone.abort();
    expect((await run).kind).toBe("cancelled");
    expect(stops(made)).toHaveLength(1);
  });

  test("before the call sends nothing", async () => {
    const made = await on();
    expect((await refusal(made.start("SELECT 1", { signal: AbortSignal.abort() }))).kind).toBe("cancelled");
    expect(made.server.requests).toEqual([]);
  });
});

test("a close stops every statement, the one whose start is out among them, and admits no other", async () => {
  const made = await on();
  const running = refusal(made.start("SELECT 1"));
  await until(() => made.server.count("GetQueryExecution") > 0);
  const start = holding(made, "StartQueryExecution");
  const starting = refusal(made.start("SELECT 2"));
  await until(start.arrived);
  const closed = made.session.runs.close();
  start.go();
  await closed;
  expect([(await running).kind, (await starting).kind]).toEqual(["cancelled", "cancelled"]);
  expect(new Set(stops(made))).toEqual(new Set(made.server.executions.keys()));
  expect((await refusal(made.start("SELECT 3"))).message).toBe("The connection was closed. Nothing was sent.");
});
