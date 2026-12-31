/** The stop of a run in each order Studio may ask for it: a read ends at once, and what became of a write is told. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { rqliteProviderImpl } from "../../src/provider";
import { createStop } from "../../src/stop";
import { type FakeServer, fakeServer, OPENS, table, VERSION } from "../helpers/fake-server";
import { callContext, type Handle, openContext, refusalOf, run, served } from "../helpers/served";

const provider = served();
let server: FakeServer;
let handle: Handle;
/** The answers a test holds back. */
const held: ServerResponse[] = [];
const reached = (count = 1) => until(() => held.length === count);
const answer = (body: object): void => void held.pop()?.writeHead(200, VERSION).end(JSON.stringify(body));

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
  while (!holds()) await new Promise((later) => setTimeout(later, 2));
}

beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
  for (const path of ["/db/query", "/db/execute"]) {
    server.routes.set(path, ({ statements }, response) => {
      if (statements[0] === OPENS) return { body: { results: [table(["version text"], [["3.55.0"]])] } };
      held.push(response);
      return undefined;
    });
  }
});
beforeEach(() => {
  held.length = 0;
  server.requests.length = 0;
});
afterAll(async () => {
  await provider.close(handle, callContext());
  await server.close();
});

const ORDERS = [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]] as const;
let runs = 0;

/** A run of `statement`, and what stops it in the order given and answers what a cancel was told. */
function started(statement: string, { on = handle, deadlineMs = 20_000 } = {}) {
  const [controller, runId] = [new AbortController(), `run-${(runs += 1)}`];
  const ended = run(provider, on, statement, { runId, signal: controller.signal, deadlineMs });
  ended.catch(() => undefined);
  const stop = async (order: readonly ("cancel" | "abort")[]): Promise<boolean | undefined> => {
    let told: Promise<{ cancelled: boolean }> | undefined;
    for (const one of order) {
      if (one === "abort") controller.abort();
      else told = provider.console.cancel?.(on, { runId }, callContext());
    }
    return (await told)?.cancelled;
  };
  return { ended, stop };
}

const OPEN =
  "The statement was cancelled, but it had been sent, and rqlite may have carried it out. Look before you run it again.";
const NEVER_SENT = "The statement was cancelled before it was sent. Nothing was run.";
const DONE = "The statement had been sent when it was cancelled, and rqlite carried it out.";

describe.each(ORDERS.map((order) => [order] as const))("a stop by %j", (order) => {
  const isAsked = order.some((one) => one === "cancel");

  test("ends a read at once", async () => {
    const { ended, stop } = started("SELECT 1");
    await reached();
    const told = stop(order);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
    expect(await told).toBe(isAsked ? true : undefined);
  });

  test("lets a write that was sent come to its answer", async () => {
    const { ended, stop } = started("DELETE FROM t");
    await reached();
    const told = stop(order);
    answer({ results: [{ rows_affected: 3 }] });
    expect(await ended).toMatchObject({ changed: 3, warnings: [DONE] });
    expect(await told).toBe(isAsked ? false : undefined);
  });

  test("tells the refusal of a write that was sent", async () => {
    const { ended, stop } = started("DELETE FROM t");
    await reached();
    const told = stop(order);
    answer({ results: [{ error: "no such table: t" }] });
    expect(await refusalOf(ended)).toEqual({ kind: "query", message: "no such table: t." });
    expect(await told).toBe(isAsked ? false : undefined);
  });

  test("says that a write whose answer never came may have been carried out", async () => {
    // The answer is waited for only as long as the call has time.
    const { ended, stop } = started("DELETE FROM t", { deadlineMs: 600 });
    await reached();
    const told = stop(order);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: OPEN });
    expect(await told).toBe(isAsked ? true : undefined);
  });
});

describe("a write that was not sent never is", () => {
  test("where it waited for a place", async () => {
    const before = [started("DELETE FROM a"), started("DELETE FROM b")];
    await reached(2);
    const { ended, stop } = started("DELETE FROM c");
    expect(await stop(["cancel"])).toBe(true);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: NEVER_SENT });
    answer({ results: [{}] });
    answer({ results: [{}] });
    await Promise.all(before.map((one) => one.ended));
    expect(server.sent().toSorted()).toEqual(["DELETE FROM a", "DELETE FROM b"]);
  });

  test("where the name was still looked up", async () => {
    const silent: SocketEgress = { lookup: () => (() => undefined) as never };
    let calls = 0;
    const once: SocketEgress = {
      lookup: (host) => ((calls += 1) === 1 ? callContext().socketEgress : silent)?.lookup(host) as never,
    };
    const own = await provider.open(openContext(server.port, { connection: { host: "localhost" }, egress: once }));
    const { ended, stop } = started("DELETE FROM t", { on: own.handle });
    expect(await stop(["cancel"])).toBe(true);
    expect((await refusalOf(ended)).message).toBe(NEVER_SENT);
    expect(server.sent()).toEqual([]);
    await provider.close(own.handle, callContext());
  });

  test("where the session is closed while it waits, and those that were sent are told as open", async () => {
    const own = await provider.open(openContext(server.port));
    const before = [started("DELETE FROM a", { on: own.handle }), started("DELETE FROM b", { on: own.handle })];
    await reached(2);
    const { ended } = started("DELETE FROM c", { on: own.handle });
    await provider.close(own.handle, callContext());
    expect((await refusalOf(ended)).message).toBe("The connection was closed. Nothing was run.");
    for (const { ended: sent } of before) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await refusalOf(sent)).message).toBe(
        "The connection was closed. rqlite may have carried it out. Look before you run it again.",
      );
    }
  });
});

test("a TLS handshake that is still going on is stopped, and nothing was sent", async () => {
  // It takes the connection and never answers the hello.
  const taken: string[] = [];
  const mute: Server = createServer((socket) => {
    socket.on("data", () => taken.push("hello"));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
  const { port } = mute.address() as AddressInfo;
  const controller = new AbortController();
  const opening = provider.open(openContext(port, { tls: { mode: "require" }, signal: controller.signal }));
  await until(() => taken.length === 1);
  controller.abort();
  expect(await refusalOf(opening)).toEqual({ kind: "cancelled", message: "The request was cancelled." });
  mute.close();
});

describe("the end of the time", () => {
  let short: Handle;
  beforeAll(async () => {
    ({ handle: short } = await provider.open(openContext(server.port, { statementTimeoutMs: 60 })));
  });
  afterAll(() => provider.close(short, callContext()));

  test("ends a read", async () => {
    const { ended } = started("SELECT 1", { on: short });
    expect(await refusalOf(ended)).toEqual({
      kind: "timeout",
      message: "The statement took longer than its time, so it was ended.",
    });
  });

  test("waits for the answer to a write", async () => {
    const { ended } = started("DELETE FROM t", { on: short });
    await reached();
    setTimeout(() => answer({ results: [{ rows_affected: 1 }] }), 100);
    expect((await ended).warnings).toEqual(["The statement took longer than its time, and rqlite carried it out."]);
  });

  test("and says that one without an answer may have been carried out", async () => {
    const { ended } = started("DELETE FROM t", { on: short, deadlineMs: 500 });
    expect(await refusalOf(ended)).toEqual({
      kind: "timeout",
      message:
        "The statement took longer than its time, but it had been sent, and rqlite may have carried it out. Look before you run it again.",
    });
  });
});

test("a run that is over leaves neither its name nor a listener, whether it was answered or refused", async () => {
  const { signal } = new AbortController();
  const calls = new Map<string, number>();
  const count = (name: "addEventListener" | "removeEventListener") => {
    const own = signal[name].bind(signal);
    signal[name] = (type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions) => {
      if (type === "abort") calls.set(name, (calls.get(name) ?? 0) + 1);
      own(type, listener, options);
    };
  };
  count("addEventListener");
  count("removeEventListener");
  for (const result of [{}, { error: "no such table: t" }, {}]) {
    const before = held.length;
    const ended = run(provider, handle, "DELETE FROM t", { runId: "the same", signal }).catch(() => undefined);
    // oxlint-disable-next-line no-await-in-loop -- one run after the other, under one name.
    await reached(before + 1);
    answer({ results: [result] });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await ended;
  }
  expect(server.sent()).toHaveLength(3);
  expect(calls.get("addEventListener")).toBeGreaterThan(2);
  expect(calls.get("removeEventListener")).toBe(calls.get("addEventListener"));
});

test("a call that was stopped before it began sends nothing", async () => {
  // The record itself: the SDK in front of it does not call it with such a signal.
  const impl = rqliteProviderImpl();
  const { handle: own } = await impl.open(openContext(server.port));
  server.requests.length = 0;
  const statement = { statement: "DELETE FROM t", page: { unlimited: true } } as const;
  const ended = impl.console.execute(own, statement, callContext({ signal: AbortSignal.abort() }));
  expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: NEVER_SENT });
  expect(server.requests).toEqual([]);
  await impl.close(own, callContext());
});

test("a run is stopped for the first reason alone, and not at all behind its end", async () => {
  const twice = createStop();
  const told = [twice.stop("timeout"), twice.stop("cancelled")];
  expect(twice.reason).toBe("timeout");
  twice.over(true);
  expect(await Promise.all(told)).toEqual([true, true]);
  const late = createStop();
  late.over(false);
  expect(await late.stop("cancelled")).toBe(false);
  expect([late.reason, late.signal.aborted]).toEqual([undefined, false]);
});
