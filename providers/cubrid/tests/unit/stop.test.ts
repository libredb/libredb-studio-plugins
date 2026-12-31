/**
 * How a request that is out ends when its call is stopped, counted by the signals the broker received. The times are the
 * package's own but for the ten seconds, which are cut short.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { CubridError, STILL_RUNNING } from "../../src/errors";
import { Session } from "../../src/session";
import { type Broker, type BrokerOptions, startBroker } from "../helpers/broker";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";

const brokers: Broker[] = [];
async function connected(options: BrokerOptions): Promise<{ readonly broker: Broker; readonly session: Session }> {
  const broker = await startBroker(options);
  brokers.push(broker);
  return { broker, session: await Session.open(endpointAt(broker.port), LOOPBACK_EGRESS, AbortSignal.timeout(5_000)) };
}

const original = AbortSignal.timeout.bind(AbortSignal);
let clock: ReturnType<typeof spyOn>;
beforeEach(() => {
  clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => original(ms === 10_000 ? 300 : ms));
});
afterEach(async () => {
  clock.mockRestore();
  await Promise.all(brokers.splice(0).map((broker) => broker.stop()));
});

const never = { signal: new AbortController().signal };
const outcomeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: unknown) => (error instanceof CubridError ? `${error.kind}: ${error.message}` : String(error)),
  );
const sql = Buffer.from("UPDATE t SET a = 1");
const UPDATE = { type: 22, rows: [], total: 3 };

/** Runs a statement and stops it `after` milliseconds behind its sending. */
async function stoppedAfter(session: Session, after: number, reason?: Error): Promise<string> {
  const read = await session.prepare(sql, true, never);
  const stop = new AbortController();
  const running = session.execute(read, { signal: stop.signal, commits: true, fetches: false });
  setTimeout(() => stop.abort(reason), after);
  return outcomeOf(running);
}

describe("a statement that runs", () => {
  test("is given one signal, no sooner than 100 ms after it was sent, and the connection goes on", async () => {
    const { broker, session } = await connected({ script: () => ({ ...UPDATE, runsFor: 4_000 }) });
    expect(await stoppedAfter(session, 5)).toBe("cancelled: The statement was cancelled.");
    expect(broker.signals).toMatchObject([{ answered: 9_000, text: sql.toString() }]);
    expect(broker.signals[0]?.sinceRequest).toBeGreaterThan(95);
    expect(session.usable).toBe(true);
    // The signal ended it, so nothing stands behind it.
    expect(broker.functions()).toEqual([2, 3]);
  });

  test("and has ended by itself within that time is answered as it ended, with no signal", async () => {
    const { broker, session } = await connected({ script: () => ({ ...UPDATE, runsFor: 40 }) });
    expect(await stoppedAfter(session, 5)).toBe("answered");
    expect(broker.signals).toEqual([]);
  });

  test("whose time is over is left half a second for the server's own time to end it", async () => {
    const { broker, session } = await connected({ script: () => ({ ...UPDATE, runsFor: 4_000 }) });
    const late = new DOMException("late", "TimeoutError");
    expect(await stoppedAfter(session, 150, late)).toBe(
      "timeout: The server did not answer within the time of the call.",
    );
    expect(broker.signals[0]?.sinceRequest).toBeGreaterThan(600);
    expect(broker.signals).toHaveLength(1);
  });

  test("and does not end is given up with its connection, and nobody is told that it was stopped", async () => {
    const { broker, session } = await connected({ script: () => ({ ...UPDATE, runsFor: 4_000, deaf: true }) });
    expect(await stoppedAfter(session, 120)).toBe(`cancelled: ${STILL_RUNNING}`);
    expect(broker.signals).toHaveLength(1);
    expect([session.usable, session.closedByStop]).toEqual([false, true]);
  });

  test("and ends just before its signal comes leaves the signal to a request that does nothing", async () => {
    const { broker, session } = await connected({
      script: (text) => (text === "SELECT 2" ? undefined : { ...UPDATE, runsFor: 140 }),
      signal: { reachesAfter: 60 },
    });
    expect(await stoppedAfter(session, 5)).toBe("answered");
    expect(broker.functions()).toEqual([2, 3, 15]);
    expect(await outcomeOf(session.prepare(Buffer.from("SELECT 2"), true, never))).toBe("answered");
  });

  test("needs no such request where the broker signalled nobody", async () => {
    const { broker, session } = await connected({
      script: () => ({ ...UPDATE, runsFor: 160 }),
      signal: { answer: Buffer.from([0xff, 0xff, 0xfc, 0x05]), reachesAfter: 1_000 },
    });
    expect(await stoppedAfter(session, 5)).toBe("answered");
    expect(broker.functions()).toEqual([2, 3]);
  });

  test("is waited for where the broker does not hear the question", async () => {
    const { broker, session } = await connected({
      script: () => ({ ...UPDATE, runsFor: 160, deaf: true }),
      signal: { answer: "close" },
    });
    expect(await stoppedAfter(session, 5)).toBe("answered");
    expect(broker.functions()).toEqual([2, 3, 15]);
  });

  test("is signalled once however often its call is stopped, with a slow way between", async () => {
    const { broker, session } = await connected({ script: () => ({ ...UPDATE, runsFor: 4_000 }), slowBy: 20 });
    const read = await session.prepare(sql, true, never);
    const [first, second] = [new AbortController(), new AbortController()];
    const signal = AbortSignal.any([first.signal, second.signal]);
    const running = outcomeOf(session.execute(read, { signal, commits: true, fetches: false }));
    setTimeout(() => first.abort(), 10);
    setTimeout(() => second.abort(), 60);
    expect(await running).toBe("cancelled: The statement was cancelled.");
    expect(broker.signals).toHaveLength(1);
  });
});

test("a statement the server still reads is signalled too, since it can wait for a lock there", async () => {
  const { broker, session } = await connected({ script: () => ({ preparesFor: 4_000 }) });
  const stop = new AbortController();
  const reading = outcomeOf(session.prepare(sql, true, { signal: stop.signal }));
  setTimeout(() => stop.abort(), 10);
  expect(await reading).toBe("cancelled: The statement was cancelled.");
  expect(broker.signals).toHaveLength(1);
});

test("the rows of a result are waited for without a signal", async () => {
  const { broker, session } = await connected({ slowBy: 60 });
  const read = await session.prepare(Buffer.from("SELECT 1"), true, never);
  await session.execute(read, { ...never, commits: true, fetches: true });
  const stop = new AbortController();
  const fetching = outcomeOf(session.fetchPage(read, 1, { signal: stop.signal }));
  setTimeout(() => stop.abort(), 5);
  expect(await fetching).toBe("answered");
  expect([broker.signals.length, session.usable]).toEqual([0, true]);
});

test("an interruption nobody here asked for is the server's", async () => {
  const { session } = await connected({ script: () => ({ ...UPDATE, error: { code: -4, message: "x" } }) });
  const read = await session.prepare(sql, true, never);
  expect(await outcomeOf(session.execute(read, { ...never, commits: true, fetches: false }))).toBe(
    "cancelled: The statement was interrupted on the server.",
  );
});
