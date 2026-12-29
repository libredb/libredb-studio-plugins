/** The connections of one handle: one for each scope, four at the most, and none that outlives its caller. */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Session } from "../../src/session";
import { MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS, Sessions } from "../../src/sessions";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { type HanaServer, type HanaServerOptions, startHanaServer } from "../helpers/hana-server";
import { type Opened, opened, refusalOf } from "../helpers/served";
import { table } from "../helpers/wire";

let server: HanaServer;
let on: Opened;
let isOpen = false;

async function connect(options: HanaServerOptions = {}): Promise<void> {
  server = await startHanaServer({ answer: ({ text }) => (text === "SLOW" ? "hold" : table([[1]])), ...options });
  on = await opened(server.port);
  isOpen = true;
}
async function close(): Promise<void> {
  isOpen = false;
  await on.close();
}
beforeEach(() => connect());
afterEach(async () => {
  jest.useRealTimers();
  if (isOpen) await close();
  await server.stop();
});

/** On which connection each statement of a test came. */
const placeOf = (statement: string): number[] =>
  server.requests.filter(({ text }) => text === statement).map(({ connection }) => connection);

const until = async (holds: () => boolean): Promise<void> => {
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!holds()) await Bun.sleep(1);
};

test("a scope keeps its connection, another has its own, and a statement without one ends its own", async () => {
  await on.rows("A1", { scope: "a" });
  await on.rows("B1", { scope: "b" });
  await on.rows("A2", { scope: "a" });
  await on.rows("NONE");
  await until(() => server.connections.open === 3);
  expect(["A1", "B1", "A2", "NONE"].map(placeOf)).toEqual([[2], [3], [2], [4]]);
  await on.endScope("a");
  await on.endScope("never opened");
  await until(() => server.connections.open === 2);
  await on.rows("A3", { scope: "a" });
  expect(placeOf("A3")).toEqual([5]);
});

test("two statements of a scope whose connection is gone share the new one", async () => {
  await close();
  await server.stop();
  await connect({ answer: ({ text }) => (text === "GONE" ? "close" : table([[1]])) });
  await refusalOf(on.execute("GONE", { scope: "a" }));
  await refusalOf(on.execute("A0", { scope: "a" }));
  expect(placeOf("A0")).toEqual([]);
  await Promise.all([on.rows("A1", { scope: "a" }), on.rows("A2", { scope: "a" })]);
  expect(placeOf("A2")).toEqual(placeOf("A1"));
  await on.endScope("a");
  await until(() => server.connections.open === 1);
});

test("a statement that is run again at once shares its new connection with the ones after the last refusal", async () => {
  await close();
  await server.stop();
  const lost = Promise.withResolvers<void>();
  await connect({
    answer: async ({ text }) => {
      if (text !== "GONE") return table([[1]]);
      await lost.promise;
      return "close";
    },
  });
  const gone = refusalOf(on.execute("GONE", { scope: "a" }));
  const [first, ...others] = Array.from({ length: 6 }, (_, index) =>
    refusalOf(on.execute(`W${index}`, { scope: "a" })),
  );
  await until(() => placeOf("GONE").length === 1);
  await Bun.sleep(10);
  lost.resolve();
  const again = first?.then(() => on.rows("AGAIN", { scope: "a" }));
  await gone;
  for (const refused of await Promise.all([first, ...others])) expect(refused?.message).toContain("are gone");
  expect(await again).toEqual([[1]]);
  await on.rows("NEXT", { scope: "a" });
  expect(placeOf("AGAIN")).toHaveLength(1);
  expect(placeOf("NEXT")).toEqual(placeOf("AGAIN"));
});

test("a lost connection gives its place back, whether its scope ends or not", async () => {
  await close();
  await server.stop();
  await connect({ answer: ({ text }) => (text === "GONE" ? "close" : table([[1]])) });
  for (let index = 0; index <= MAX_STATEMENT_SESSIONS; index++) {
    // oxlint-disable-next-line no-await-in-loop -- one connection is lost after another.
    await refusalOf(on.execute("GONE", { scope: `s${index}` }));
  }
  expect(await on.rows("NEXT")).toEqual([[1]]);
});

test("a lost connection gives its place back once, however many statements met its end", async () => {
  await close();
  await server.stop();
  await connect({
    answer: async ({ text }) => {
      if (text === "SLOW") return "hold";
      await Bun.sleep(20);
      return "close";
    },
  });
  await Promise.all(["GONE", "BEHIND", "LAST"].map((text) => refusalOf(on.execute(text, { scope: "a" }))));
  const more = Array.from({ length: MAX_STATEMENT_SESSIONS + 1 }, (_, index) =>
    refusalOf(on.execute("SLOW", { scope: `s${index}` })),
  );
  await until(() => placeOf("SLOW").length >= MAX_STATEMENT_SESSIONS);
  await Bun.sleep(30);
  expect(placeOf("SLOW")).toHaveLength(MAX_STATEMENT_SESSIONS);
  await close();
  await Promise.all(more);
});

test("a statement whose time ends while its connection opens was not sent, and says so", async () => {
  await close();
  await server.stop();
  await connect({ intercept: ({ type, connection }) => (type === 65 && connection === 2 ? "hold" : undefined) });
  const late = await refusalOf(on.execute("LATE", {}, { signal: AbortSignal.timeout(20) }));
  expect(late).toMatchObject({
    kind: "timeout",
    message:
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
  });
});

test("a statement goes on where the one that opened its scope's connection was cancelled over it", async () => {
  await close();
  await server.stop();
  let held = 0;
  // The first sign-in of a statement's connection is never answered.
  await connect({
    intercept: ({ type, connection }) => (type === 65 && connection === 2 && held++ === 0 ? "hold" : undefined),
  });
  const first = refusalOf(on.execute("FIRST", { scope: "a", runId: "f" }));
  const second = on.rows("SECOND", { scope: "a" });
  await until(() => held === 1);
  await on.cancel("f");
  expect((await first).kind).toBe("cancelled");
  expect(await second).toEqual([[1]]);
  expect([placeOf("FIRST"), placeOf("SECOND")]).toEqual([[], [3]]);
});

describe(`with ${MAX_STATEMENT_SESSIONS} statements running`, () => {
  const fill = async (): Promise<Promise<unknown>[]> => {
    const running = Array.from({ length: MAX_STATEMENT_SESSIONS }, (_, index) =>
      refusalOf(on.execute("SLOW", { runId: `r${index}` })),
    );
    await until(() => placeOf("SLOW").length === MAX_STATEMENT_SESSIONS);
    return running;
  };

  test("the next waits for one to end", async () => {
    await fill();
    const next = on.rows("NEXT");
    await Bun.sleep(20);
    expect(placeOf("NEXT")).toEqual([]);
    await on.cancel("r0");
    expect(await next).toEqual([[1]]);
  });

  test("the next is refused after the wait, and one that is stopped while it waits is stopped at once", async () => {
    await fill();
    const stopped = refusalOf(on.execute("STOPPED", { runId: "waiting" }));
    await Bun.sleep(5);
    await on.cancel("waiting");
    expect(await stopped).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent.",
    });
    expect(await refusalOf(on.execute("STOPPED", {}, { signal: AbortSignal.timeout(20) }))).toMatchObject({
      kind: "timeout",
      message:
        "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    });
    jest.useFakeTimers();
    const refused = refusalOf(on.execute("NEXT", {}, { deadlineMs: 60_000 }));
    // oxlint-disable-next-line no-await-in-loop -- the statement gets to its wait first.
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    jest.advanceTimersByTime(SESSION_WAIT_MS + 1);
    jest.useRealTimers();
    expect(await refused).toMatchObject({ kind: "pool-exhausted" });
    expect([...placeOf("NEXT"), ...placeOf("STOPPED")]).toEqual([]);
  });
});

test("a closed handle ends what runs, what is kept and what is opening, and leaves no connection", async () => {
  await on.rows("KEPT", { scope: "a" });
  const running = refusalOf(on.execute("SLOW", { scope: "b" }));
  await until(() => placeOf("SLOW").length === 1);
  const opening = refusalOf(on.execute("LATE", { scope: "c" }));
  await close();
  expect([(await running).kind, (await opening).kind]).toEqual(["cancelled", "cancelled"]);
  await server.idle();
  expect(placeOf("LATE")).toEqual([]);
});

test("a read of the tree is asked once more where its connection was gone, and a statement never", async () => {
  await close();
  await server.stop();
  let lost = 0;
  await connect({
    answer: ({ text }) => {
      if (text.includes("SYS.SCHEMAS") && lost++ === 0) return "close";
      return text === "GONE" ? "close" : table([["ALICE"]]);
    },
  });
  expect(await on.tree({ action: "containers" })).toMatchObject({ containers: [{ name: "ALICE" }] });
  expect(lost).toBe(2);
  // Whatever the user's connection may do, the one of the tree never writes: the first one and the one that replaced it.
  expect(placeOf("SET TRANSACTION READ ONLY")).toEqual([1, 2]);
  expect((await refusalOf(on.execute("GONE"))).kind).toBe("connection");
  expect(placeOf("GONE")).toHaveLength(1);
});

test("a connection that opens as the handle is closed is closed too", async () => {
  await on.close();
  const signal = new AbortController().signal;
  const endpoint = endpointAt(server.port);
  const first = await Session.open(endpoint, LOOPBACK_EGRESS, signal, true);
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
  await server.idle();
  isOpen = false;
});
