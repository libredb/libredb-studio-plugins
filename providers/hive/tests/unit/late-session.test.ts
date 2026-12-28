/** A session the server opens after its caller was stopped: it is ended on the server all the same. */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { LATE_SESSION_MS, Session } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { failed, type FakeHive, type FakeOptions, startFakeHive } from "../helpers/fake-hive";
import { open, opened, type Opening, refusalOf } from "../helpers/served";

const servers: FakeHive[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

/** A server that answers OpenSession when `let go`, but for the first `quick` of them. */
async function slowToOpen(mode: "sasl" | "nosasl" | "http", quick: number, instead?: FakeOptions["instead"]) {
  const gate = Promise.withResolvers<void>();
  let opens = 0;
  const server = await startFakeHive({
    mode,
    ...(instead === undefined ? {} : { instead }),
    before({ name }) {
      if (name !== "OpenSession") return undefined;
      opens += 1;
      return opens > quick ? gate.promise : undefined;
    },
  });
  servers.push(server);
  return { server, letGo: () => gate.resolve() };
}

const count = (server: FakeHive, name: string): number => server.names().filter((each) => each === name).length;
/** The ends of sessions, without the question a connection without a login starts with. */
const ends = (server: FakeHive): number =>
  server.calls.filter(({ name, request }) => {
    const { "1": handle } = request as { "1": { "1": { "1": string } } };
    return name === "CloseSession" && handle["1"]["1"].includes("session");
  }).length;

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!holds()) await Bun.sleep(1);
}

const WAYS = {
  sasl: {},
  nosasl: { thriftAuth: "none", password: "" },
  http: { thriftTransport: "http" },
} as const satisfies Record<string, Opening["connection"]>;

describe.each(["sasl", "nosasl", "http"] as const)(
  "a session that opens after its caller was stopped, over %s",
  (mode) => {
    const connection = WAYS[mode];

    test("is closed on the server where the connection was opening", async () => {
      const { server, letGo } = await slowToOpen(mode, 0);
      const controller = new AbortController();
      const waiting = refusalOf(open(server.port, { connection, signal: controller.signal }));
      await until(() => count(server, "OpenSession") === 1);
      controller.abort();
      expect(await waiting).toMatchObject({ kind: "cancelled" });
      expect(ends(server)).toBe(0);
      letGo();
      await until(() => ends(server) === 1);
      if (mode !== "http") await until(() => server.connections.open === 0);
      expect(count(server, "OpenSession")).toBe(1);
    });

    test("is closed where a statement was starting, and the connection's end waits for that", async () => {
      const { server, letGo } = await slowToOpen(mode, 1);
      const hive = await opened(server.port, { connection });
      const waiting = refusalOf(hive.execute("SELECT 1", { runId: "one" }));
      await until(() => count(server, "OpenSession") === 2);
      expect(await hive.cancel("one")).toBe(true);
      expect(await waiting).toMatchObject({ kind: "cancelled" });
      let closed = false;
      const closing = hive.close().then(() => (closed = true));
      await until(() => ends(server) === 1);
      await Bun.sleep(20);
      expect(closed).toBe(false);
      letGo();
      await closing;
      expect(ends(server)).toBe(2);
      expect(server.statements).toEqual([]);
    });
  },
);

test("a session is not asked for again without a setting once its caller was stopped", async () => {
  const { server, letGo } = await slowToOpen("sasl", 0, ({ name }) =>
    name === "OpenSession" ? failed("Cannot modify hive.server2.async.exec.async.compile at runtime.") : undefined,
  );
  const controller = new AbortController();
  const waiting = refusalOf(open(server.port, { signal: controller.signal }));
  await until(() => count(server, "OpenSession") === 1);
  controller.abort();
  expect(await waiting).toMatchObject({ kind: "cancelled" });
  letGo();
  await until(() => server.connections.open === 0);
  expect(count(server, "OpenSession")).toBe(1);
});

test("a caller that was stopped before its session is asked for leaves no end to wait for", async () => {
  const { server } = await slowToOpen("http", 1);
  const endpoint = endpointAt(server.port, { ...WAYS.http, thriftAuth: "password", user: "alice", password: "p" });
  const endings: Promise<void>[] = [];
  const opening = Session.open(endpoint, LOOPBACK_EGRESS, AbortSignal.abort(), (ending) => void endings.push(ending));
  await expect(opening).rejects.toMatchObject({ kind: "cancelled" });
  expect([endings, server.names()]).toEqual([[], []]);
});

test("a server that never opens the session is waited for 30 seconds more, and then let go", async () => {
  const { server } = await slowToOpen("sasl", 0);
  const controller = new AbortController();
  const waiting = refusalOf(open(server.port, { signal: controller.signal }));
  await until(() => count(server, "OpenSession") === 1);
  jest.useFakeTimers();
  try {
    controller.abort();
    jest.advanceTimersByTime(LATE_SESSION_MS - 1);
    await waiting;
    expect([LATE_SESSION_MS, server.connections.open]).toEqual([30_000, 1]);
    jest.advanceTimersByTime(1);
  } finally {
    jest.useRealTimers();
  }
  await until(() => server.connections.open === 0);
});
