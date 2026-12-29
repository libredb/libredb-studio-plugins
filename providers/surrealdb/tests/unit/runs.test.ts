/** The ends of a run: a cancel, the call's signal, its time and the close, at each place a run can be. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { begin, end, int, one, rows, startServer, type Step, stopServers, until, whole } from "../helpers/fake-server";
import {
  answered,
  bare,
  callContext,
  connectionTo,
  impl,
  openContext,
  refusalOf,
  rejection,
  run,
  serve,
} from "../helpers/served";

afterEach(stopServers);

const STREAM: readonly Step[] = [begin(1), rows(0, [int(1)], { last: false }), "hold"];
const cancel = (session: Parameters<typeof run>[0]) => impl.console.cancel?.(session, { runId: "one" }, callContext());

describe("the orders of a cancel and an abort", () => {
  test.each<[string, readonly ("cancel" | "abort")[]]>([
    ["a cancel alone", ["cancel"]],
    ["an abort alone", ["abort"]],
    ["a cancel, then an abort", ["cancel", "abort"]],
    ["an abort, then a cancel", ["abort", "cancel"]],
  ])("%s ends the call once, and the run is told as cancelled", async (_, order) => {
    const { server, session } = await serve(() => STREAM);
    const controller = new AbortController();
    const answer = await run(session, "SELECT * FROM a", {
      runId: "one",
      ctx: callContext(20_000, { signal: controller.signal }),
    });
    const reading = rejection(answered(answer));
    await Bun.sleep(10);
    const cancelled: unknown[] = [];
    for (const step of order) {
      if (step === "abort") controller.abort();
      // oxlint-disable-next-line no-await-in-loop -- the two follow each other.
      else cancelled.push(await cancel(session));
    }
    expect(refusalOf(await reading)).toMatchObject({ kind: "cancelled", message: "The statement was cancelled." });
    if (order[0] === "cancel") expect(cancelled).toEqual([{ cancelled: true }]);
    await until(() => server.cancelled() > 0);
    expect(server.cancelled()).toBe(1);
    expect(await cancel(session)).toEqual({ cancelled: false });
  });
});

test("a run that is stopped before it is sent sends nothing", async () => {
  const server = await startServer({ query: () => whole(int(1)) });
  const { handle } = await bare.open(openContext(connectionTo(server.port)));
  server.received.length = 0;
  const request = { statement: "CREATE a", page: { limit: 10, offset: 0 } };
  const stopped = callContext(20_000, { signal: AbortSignal.abort() });
  const refusal = refusalOf(await rejection(bare.console.execute(handle, request, stopped)));
  expect(refusal).toEqual({ kind: "cancelled", message: "The statement was cancelled before it was sent." });
  expect(server.received).toEqual([]);
});

test("a run that may write says what its stop may leave", async () => {
  const { server, session } = await serve(() => [begin(2), one(0, int(1)), "hold"]);
  const running = rejection(run(session, "CREATE a; CREATE b", { runId: "one" }));
  await until(() => server.received.length > 0);
  await cancel(session);
  expect(refusalOf(await running)).toEqual({
    kind: "cancelled",
    message:
      "The server ends a statement whose call is ended. A statement that had finished by then keeps what it wrote: look at the data before you run the text again.",
  });
});

test("the time of a statement ends it, and so does the call's", async () => {
  const bounded = await serve(() => STREAM, { statementTimeoutMs: 60 });
  const told = { kind: "timeout", message: "The statement took longer than its time and was ended." };
  expect(refusalOf(await rejection(run(bounded.session, "SELECT * FROM a").then(answered)))).toEqual(told);
  const { session } = await serve(() => STREAM);
  const ctx = callContext(80);
  expect(refusalOf(await rejection(run(session, "SELECT * FROM a", { ctx }).then(answered)))).toEqual(told);
  expect(Date.now()).toBeLessThanOrEqual(ctx.deadline + 20);
});

test("a stop behind the end changes nothing", async () => {
  const { server, session } = await serve(() => [begin(1), rows(0, [int(1)]), end(1)]);
  const answer = await run(session, "UPDATE a", { runId: "one" });
  expect(await cancel(session)).toEqual({ cancelled: false });
  expect((await answered(answer)).results[0]?.rows).toEqual([{ value: 1 }]);
  await Bun.sleep(20);
  expect(server.cancelled()).toBe(0);
});

test("a run that is over holds neither its name nor the call's signal", async () => {
  const { session } = await serve(() => [begin(1), rows(0, [int(1)]), end(1)]);
  for (const text of ["SELECT * FROM a", "CREATE a", "SELECT * FROM a"]) {
    const { signal } = new AbortController();
    const removed = spyOn(signal, "removeEventListener");
    // oxlint-disable-next-line no-await-in-loop -- each run takes the name the one before it had.
    await answered(await run(session, text, { runId: "one", ctx: callContext(20_000, { signal }) }));
    expect(removed).toHaveBeenCalled();
  }
});

test("a stop while a text that may write is read to its end is what the run is told by", async () => {
  const unknown = { value: "later" };
  const { server, session } = await serve(() => [begin(1), rows(0, [unknown], { last: false }), "hold"]);
  const running = rejection(run(session, "CREATE a", { runId: "one" }));
  await until(() => server.received.length > 0);
  await cancel(session);
  expect(refusalOf(await running).kind).toBe("cancelled");
});

test("a close ends the runs that are out", async () => {
  const { server, session } = await serve(() => STREAM);
  const both = ["one", "two"].map((runId) => rejection(run(session, "SELECT * FROM a", { runId }).then(answered)));
  await until(() => server.received.length === 2);
  await impl.close(session, callContext());
  for (const refusal of await Promise.all(both)) expect(refusalOf(refusal).kind).toBe("cancelled");
});

test("a second run of a name that is out is refused, and the first goes on", async () => {
  const { session } = await serve(() => STREAM);
  const first = await run(session, "SELECT * FROM a", { runId: "one" });
  expect(refusalOf(await rejection(run(session, "SELECT * FROM a", { runId: "one" }))).kind).toBe(
    "refused-before-send",
  );
  expect(await cancel(session)).toEqual({ cancelled: true });
  await first.results[0]?.close();
});
