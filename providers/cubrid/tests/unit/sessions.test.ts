/** The connections of one handle: one for each scope, four at the most, and none that outlives its caller. */
import { describe, expect, jest, spyOn, test } from "bun:test";
import { Session } from "../../src/session";
import { MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS, Sessions } from "../../src/sessions";
import { type Broker, startBroker } from "../helpers/broker";
import { connected, until } from "../helpers/connected";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { refusalOf } from "../helpers/served";

const slowly = (statement: string) => (statement === "SLOW" ? { runsFor: 5_000 } : {});
/** On which connection each statement came. */
const placeOf = (broker: Broker, statement: string): number[] =>
  broker.requests.filter(({ fn, text }) => fn === 2 && text === statement).map(({ session }) => session);
const isLogin = (broker: Broker, count: number) => () => broker.signIns.length >= count;

test("a scope keeps its connection, another has its own, and a statement without one ends its own", async () => {
  const { broker, on } = await connected();
  await on.rows("A1", { scope: "a" });
  await on.rows("B1", { scope: "b" });
  await on.rows("A2", { scope: "a" });
  await on.rows("NONE");
  await until(() => broker.connections.open === 3);
  expect(["A1", "B1", "A2", "NONE"].map((each) => placeOf(broker, each))).toEqual([[2], [3], [2], [4]]);
  await on.endScope("a");
  await on.endScope("never opened");
  await until(() => broker.connections.open === 2);
  await on.rows("A3", { scope: "a" });
  expect(placeOf(broker, "A3")).toEqual([5]);
});

test("two statements of a scope whose connection is gone share the new one", async () => {
  const { broker, on } = await connected(undefined, {
    intercept: ({ fn, text }) => (fn === 2 && text === "GONE" ? "close" : undefined),
  });
  await on.rows("SET @a = 1", { scope: "a" });
  await refusalOf(on.execute("GONE", { scope: "a" }));
  await Promise.all([on.rows("A1", { scope: "a" }), on.rows("A2", { scope: "a" })]);
  expect(placeOf(broker, "A2")).toEqual(placeOf(broker, "A1"));
  await on.endScope("a");
  await until(() => broker.connections.open === 1);
});

test("a statement that is run again at once shares its new connection with the ones after the last refusal", async () => {
  const { broker, on } = await connected((text) => (text === "GONE" ? { runsFor: 40 } : {}), {
    intercept: ({ fn, args }, session) => (fn === 3 && session === 2 && args.length > 0 ? gone() : undefined),
  });
  let lost = false;
  const gone = () => {
    lost = true;
    return "close" as const;
  };
  const first = refusalOf(on.execute("GONE", { scope: "a" }));
  const others = Array.from({ length: 6 }, (_, index) => refusalOf(on.execute(`W${index}`, { scope: "a" })));
  const again = others[0]?.then(() => on.rows("AGAIN", { scope: "a" }));
  await first;
  expect(lost).toBe(true);
  for (const refused of await Promise.all(others)) expect(refused.message).toContain("are gone");
  expect(await again).toEqual([[1]]);
  await on.rows("NEXT", { scope: "a" });
  expect(placeOf(broker, "AGAIN")).toHaveLength(1);
  expect(placeOf(broker, "NEXT")).toEqual(placeOf(broker, "AGAIN"));
});

test("a lost connection gives its place back once, whether its scope ends or not", async () => {
  const { broker, on } = await connected(slowly, {
    intercept: ({ text }) => (text === "GONE" ? "close" : undefined),
  });
  await on.rows("SET @a = 1", { scope: "s" });
  await Promise.all(["GONE", "BEHIND", "LAST"].map((text) => refusalOf(on.execute(text, { scope: "s" }))));
  for (let index = 0; index <= MAX_STATEMENT_SESSIONS; index++) {
    // oxlint-disable-next-line no-await-in-loop -- one connection is lost after another.
    await refusalOf(on.execute("GONE", { scope: `s${index}` }));
  }
  const more = Array.from({ length: MAX_STATEMENT_SESSIONS + 1 }, (_, index) =>
    refusalOf(on.execute("SLOW", { scope: `t${index}`, runId: `t${index}` })),
  );
  await until(() => placeOf(broker, "SLOW").length >= MAX_STATEMENT_SESSIONS);
  await Bun.sleep(30);
  expect(placeOf(broker, "SLOW")).toHaveLength(MAX_STATEMENT_SESSIONS);
  await Promise.all(more.map((_, index) => on.cancel(`t${index}`)));
  await Promise.all(more);
});

test("a statement whose time ends while its connection opens was not sent, and says so", async () => {
  const { broker, on } = await connected(undefined, { slowBy: 40 });
  const late = await refusalOf(on.execute("LATE", {}, { signal: AbortSignal.timeout(20) }));
  expect(late).toMatchObject({
    kind: "timeout",
    message:
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
  });
  await until(() => broker.connections.open === 1);
  expect(placeOf(broker, "LATE")).toEqual([]);
});

test("a statement goes on where the one that opened its scope's connection was cancelled over it", async () => {
  const { broker, on } = await connected(undefined, { slowBy: 20 });
  const first = refusalOf(on.execute("FIRST", { scope: "a", runId: "f" }));
  const second = on.rows("SECOND", { scope: "a" });
  await until(() => broker.connections.made === 2);
  await on.cancel("f");
  expect((await first).kind).toBe("cancelled");
  expect(await second).toEqual([[1]]);
  expect(placeOf(broker, "FIRST")).toEqual([]);
  expect(placeOf(broker, "SECOND")).toHaveLength(1);
});

describe(`with ${MAX_STATEMENT_SESSIONS} statements running`, () => {
  async function full() {
    const { broker, on } = await connected(slowly);
    const running = Array.from({ length: MAX_STATEMENT_SESSIONS }, (_, index) =>
      refusalOf(on.execute("SLOW", { runId: `r${index}` })),
    );
    await until(() => placeOf(broker, "SLOW").length === MAX_STATEMENT_SESSIONS);
    const end = async () => {
      await Promise.all(running.map((_, index) => on.cancel(`r${index}`)));
      await Promise.all(running);
    };
    return { broker, on, end };
  }

  test("the next waits for one to end", async () => {
    const { broker, on, end } = await full();
    const next = on.rows("NEXT");
    await Bun.sleep(20);
    expect(placeOf(broker, "NEXT")).toEqual([]);
    await on.cancel("r0");
    expect(await next).toEqual([[1]]);
    await end();
  });

  test("the place that is given back goes to one that still waits, not to one that was stopped", async () => {
    const { on, end } = await full();
    const stopped = refusalOf(on.execute("STOPPED", { runId: "waiting" }));
    await Bun.sleep(5);
    const next = on.rows("NEXT");
    await Bun.sleep(5);
    await on.cancel("waiting");
    await stopped;
    await on.cancel("r0");
    const first = await Promise.race([next, Bun.sleep(2_000).then(() => "still waiting")]);
    expect(first).toEqual([[1]]);
    await end();
  });

  test("the next is refused after the wait, and one that is stopped while it waits is stopped at once", async () => {
    const { broker, on, end } = await full();
    const stopped = refusalOf(on.execute("STOPPED", { runId: "waiting" }));
    await Bun.sleep(5);
    await on.cancel("waiting");
    expect(await stopped).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent.",
    });
    jest.useFakeTimers();
    const refused = refusalOf(on.execute("NEXT", {}, { deadlineMs: 60_000 }));
    // oxlint-disable-next-line no-await-in-loop -- the statement gets to its wait first.
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    jest.advanceTimersByTime(SESSION_WAIT_MS + 1);
    jest.useRealTimers();
    expect(await refused).toMatchObject({ kind: "pool-exhausted" });
    expect([...placeOf(broker, "NEXT"), ...placeOf(broker, "STOPPED")]).toEqual([]);
    await end();
  });
});

/** Waits until `count` statements run: between its two requests a statement is stopped without a signal. */
const executed = (broker: Broker, count: number) =>
  until(() => broker.requests.filter(({ fn }) => fn === 3).length === count);

test("a closed handle ends what runs, what is kept and what is opening, and leaves no connection", async () => {
  const { broker, on } = await connected(slowly);
  await on.rows("KEPT", { scope: "a" });
  const running = refusalOf(on.execute("SLOW", { scope: "b" }));
  await executed(broker, 2);
  const opening = refusalOf(on.execute("LATE", { scope: "c" }));
  await on.close();
  expect([(await running).kind, (await opening).kind]).toEqual(["cancelled", "cancelled"]);
  await broker.idle();
  expect(placeOf(broker, "LATE")).toEqual([]);
  expect(broker.signals).toHaveLength(1);
});

test("the end of a scope stops what runs in it alone", async () => {
  const { broker, on } = await connected(slowly);
  const inIt = refusalOf(on.execute("SLOW", { scope: "a" }));
  const beside = refusalOf(on.execute("SLOW", { scope: "b", runId: "b" }));
  await executed(broker, 2);
  await on.endScope("a");
  expect((await inIt).kind).toBe("cancelled");
  await until(() => broker.connections.open === 2);
  await on.cancel("b");
  expect((await beside).kind).toBe("cancelled");
  expect(broker.signals).toHaveLength(2);
});

test("a read of the tree is asked once more where its connection was gone", async () => {
  const { broker, on } = await connected((text) => (text.includes("db_user") ? { rows: [], columns: [] } : {}));
  await broker.drop();
  await on.tree({ action: "containers" });
  expect(broker.signIns).toHaveLength(2);
});

test("a read of the tree whose connection ends under it is asked once more, and not a third time", async () => {
  let asked = 0;
  let ends = 1;
  const { on } = await connected(undefined, {
    intercept: ({ fn, text }) => {
      if (fn !== 2 || !text.includes("db_user")) return undefined;
      asked += 1;
      return asked <= ends ? "close" : undefined;
    },
  });
  await on.tree({ action: "containers" }).catch(() => {});
  expect(asked).toBe(2);
  [asked, ends] = [0, 9];
  expect((await refusalOf(on.tree({ action: "containers" }))).kind).toBe("connection");
  expect(asked).toBe(2);
});

test("a connection that opens as the handle is closed is closed too", async () => {
  const broker = await startBroker();
  const { signal } = new AbortController();
  const endpoint = endpointAt(broker.port);
  const first = await Session.open(endpoint, LOOPBACK_EGRESS, signal);
  const sessions = new Sessions(endpoint, LOOPBACK_EGRESS, first, false);
  first.close();
  const original = Session.open.bind(Session);
  let closing: Promise<void> | undefined;
  const opening = spyOn(Session, "open").mockImplementation(async (...given) => {
    const session = await original(...given);
    closing = sessions.close();
    return session;
  });
  const read = sessions.catalog(signal, () => Promise.resolve("read")).catch((error: unknown) => error);
  expect(await read.finally(() => opening.mockRestore())).toMatchObject({ message: "This connection was closed." });
  await closing;
  expect(isLogin(broker, 2)()).toBe(true);
  await broker.idle();
  await broker.stop();
});
