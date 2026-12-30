/** The stop of a run in each order Studio may ask for it: a read ends at once, and what became of a write is told. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { timeOf } from "../../src/execute";
import { harperProviderImpl } from "../../src/provider";
import { createStop } from "../../src/stop";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { callContext, type Handle, openContext, refusalOf, run, served } from "../helpers/served";

const provider = served();
let server: FakeServer;
let handle: Handle;
/** The answers a test holds back. */
const held: ServerResponse[] = [];
const reached = (count = 1) => until(() => held.length === count);
/** What a DELETE of `count` rows comes to. */
const deleted = (count: number) => ({
  message: `${count} of ${count} records successfully deleted`,
  deleted_hashes: Array.from({ length: count }, (_, at) => at),
  skipped_hashes: [],
});
const answer = (body: object, status = 200): void =>
  void held.pop()?.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
  while (!holds()) await new Promise((later) => setTimeout(later, 2));
}

beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
  server.operations.set("sql", (_request, response) => {
    held.push(response);
    return undefined;
  });
  server.operations.set("describe_table", {
    body: { primary_key: "id", attributes: [{ attribute: "id", type: "Int", is_primary_key: true }] },
  });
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
  "The statement was cancelled, but it had been sent, and Harper carries out what it has begun. Look before you run it again.";
const GOES_ON = "Harper cannot stop a statement, so the server may still work on it.";
const ENDED = `The statement was cancelled. ${GOES_ON}`;
const NEVER_SENT = "The statement was cancelled before it was sent. Nothing was run.";
const DONE = "The statement had been sent when it was cancelled, and Harper carried it out.";

describe.each(ORDERS.map((order) => [order] as const))("a stop by %j", (order) => {
  const isAsked = order.some((one) => one === "cancel");

  test("ends a read at once", async () => {
    const { ended, stop } = started("SELECT 1");
    await reached();
    const told = stop(order);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: ENDED });
    expect(await told).toBe(isAsked ? true : undefined);
  });

  test("lets a write that was sent come to its answer", async () => {
    const { ended, stop } = started("DELETE FROM t");
    await reached();
    const told = stop(order);
    answer(deleted(3));
    expect(await ended).toMatchObject({ changed: 3, warnings: [DONE] });
    expect(await told).toBe(isAsked ? false : undefined);
  });

  test("tells the refusal of a write that was sent", async () => {
    const { ended, stop } = started("DELETE FROM t");
    await reached();
    const told = stop(order);
    answer({ error: "Table 't' does not exist" }, 404);
    expect(await refusalOf(ended)).toEqual({ kind: "query", message: "Table 't' does not exist." });
    expect(await told).toBe(isAsked ? false : undefined);
  });

  test("says that a write whose answer never came may have been carried out", async () => {
    // The answer is waited for only as long as the call has time.
    const { ended, stop } = started("DELETE FROM t", { deadlineMs: 350 });
    await reached();
    const told = stop(order);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: OPEN });
    expect(await told).toBe(isAsked ? true : undefined);
  });
});

test("a write that was stopped and whose connection then breaks is told as that", async () => {
  const { ended, stop } = started("DELETE FROM t");
  await reached();
  const told = stop(["cancel"]);
  held.pop()?.destroy();
  const { kind, message } = await refusalOf(ended);
  expect(kind).toBe("connection");
  expect(message).toEndWith("Harper may have carried it out. Look before you run it again.");
  expect(await told).toBe(false);
});

describe("a write that was not sent never is", () => {
  test("where it waited for a place", async () => {
    const before = [started("DELETE FROM a"), started("DELETE FROM b")];
    await reached(2);
    const { ended, stop } = started("DELETE FROM c");
    expect(await stop(["cancel"])).toBe(true);
    expect(await refusalOf(ended)).toEqual({ kind: "cancelled", message: NEVER_SENT });
    answer(deleted(0));
    answer(deleted(0));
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
        "The connection was closed. Harper may have carried it out. Look before you run it again.",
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
  test("leaves a write five seconds of its call's for its answer, or a quarter of a short one", () => {
    const of = (ms: number, writes: boolean, bound?: number) =>
      Math.round(timeOf({ deadline: Date.now() + ms }, writes, bound) / 100) * 100;
    expect([of(60_000, false), of(60_000, true), of(2_000, true)]).toEqual([59_800, 54_800, 1_500]);
    expect([of(60_000, true, 1_000), of(400, false)]).toEqual([1_000, 300]);
  });

  let short: Handle;
  beforeAll(async () => {
    ({ handle: short } = await provider.open(openContext(server.port, { statementTimeoutMs: 60 })));
  });
  afterAll(() => provider.close(short, callContext()));

  test("ends a read", async () => {
    const { ended } = started("SELECT 1", { on: short });
    expect(await refusalOf(ended)).toEqual({
      kind: "timeout",
      message: `The statement took longer than its time, so its answer is not waited for. ${GOES_ON}`,
    });
  });

  test("waits for the answer to a write", async () => {
    const { ended } = started("DELETE FROM t", { on: short });
    await reached();
    setTimeout(() => answer(deleted(1)), 100);
    expect((await ended).warnings).toEqual(["The statement took longer than its time, and Harper carried it out."]);
  });

  test("and says that one without an answer may have been carried out", async () => {
    const { ended } = started("DELETE FROM t", { on: short, deadlineMs: 500 });
    expect(await refusalOf(ended)).toEqual({
      kind: "timeout",
      message:
        "The statement took longer than its time, but it had been sent, and Harper carries out what it has begun. Look before you run it again.",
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
  for (const result of [deleted(1), { error: "none" }, deleted(1)]) {
    const before = held.length;
    const ended = run(provider, handle, "DELETE FROM t", { runId: "the same", signal }).catch(() => undefined);
    // oxlint-disable-next-line no-await-in-loop -- one run after the other, under one name.
    await reached(before + 1);
    answer(result, "error" in result ? 400 : 200);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await ended;
  }
  expect(server.sent()).toHaveLength(3);
  expect(calls.get("addEventListener")).toBeGreaterThan(2);
  expect(calls.get("removeEventListener")).toBe(calls.get("addEventListener"));
});

test("a call that was stopped before it began sends nothing", async () => {
  // The record itself: the SDK in front of it does not call it with such a signal.
  const impl = harperProviderImpl();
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
