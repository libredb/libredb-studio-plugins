/** The stop of one statement: what it asks of the server and how often, and when it says that it ended the run. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { Client, ProtonRequest } from "../../src/client";
import { TimeplusError } from "../../src/errors";
import type { StatementKind } from "../../src/statement";
import { createStop } from "../../src/stop";

const KILL = String.raw`KILL QUERY WHERE query_id = 'it\'s' SYNC`;
const LOST = new TimeplusError("connection", "lost", { unsettled: true });
const REFUSED = new TimeplusError("permission", "no", { code: 497 });

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

/** Lets every answer that is due arrive, and then `ms` go by, a look at a time. */
async function pass(ms: number): Promise<void> {
  for (let gone = 0; gone <= ms; gone += 50) {
    // oxlint-disable-next-line no-await-in-loop -- each step of the clock lets the stop go on.
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    if (gone < ms) jest.advanceTimersByTime(50);
  }
}

function stopping(answer: (at: number) => Error | undefined, kind: StatementKind = "read") {
  const asked: string[] = [];
  const client = {
    closed: false,
    async sendAside({ sql }: ProtonRequest) {
      asked.push(sql);
      const failure = answer(asked.length);
      if (failure !== undefined) throw failure;
      return { body: undefined, bytes: 0 };
    },
  } as unknown as Client;
  return { stop: createStop(client, "it's", kind), asked };
}

test("a statement that was not sent is ended without a word to the server", async () => {
  const { stop, asked } = stopping(() => undefined);
  const told = stop.stop("cancelled");
  expect([stop.unsent.aborted, stop.cut.aborted, stop.reason, stop.phase]).toEqual([
    true,
    false,
    "cancelled",
    "asking",
  ]);
  stop.over(true);
  expect(await told).toBe(true);
  await pass(500);
  expect(asked).toEqual([]);
});

test("a statement whose head came is asked for once, and its connection is closed", async () => {
  const { stop, asked } = stopping(() => undefined);
  stop.sending();
  stop.reading();
  const told = stop.stop("enough");
  await pass(50);
  expect([await told, stop.cut.aborted, stop.unconfirmed]).toEqual([true, true, false]);
  expect(asked).toEqual([KILL]);
  await stop.settled();
});

test("a statement that is still on its way is asked for until it is over", async () => {
  const { stop, asked } = stopping(() => undefined);
  stop.sending();
  const told = stop.stop("timeout");
  await pass(350);
  expect(asked.length).toBeGreaterThan(2);
  expect(stop.cut.aborted).toBe(false);
  stop.over(true);
  expect(await told).toBe(true);
  const { length } = asked;
  await pass(500);
  expect(asked).toHaveLength(length);
});

test("one that ended by itself meanwhile was not ended by the stop", async () => {
  const { stop } = stopping(() => undefined);
  stop.sending();
  const told = stop.stop("cancelled");
  await pass(50);
  stop.over(false);
  expect(await told).toBe(false);
});

test("a lost question is asked again, and after ten seconds nobody can say", async () => {
  const again = stopping((at) => (at < 3 ? LOST : undefined));
  again.stop.sending();
  again.stop.reading();
  const told = again.stop.stop("cancelled");
  await pass(300);
  expect([await told, again.asked.length]).toEqual([true, 3]);

  const never = stopping(() => LOST);
  never.stop.sending();
  never.stop.reading();
  const unknown = never.stop.stop("cancelled");
  await pass(9_500);
  expect(never.stop.unconfirmed).toBe(false);
  await pass(1_000);
  expect([await unknown, never.stop.unconfirmed]).toEqual([false, true]);
});

test("a refusal is not asked again", async () => {
  const { stop, asked } = stopping(() => REFUSED);
  stop.sending();
  const told = stop.stop("cancelled");
  await pass(50);
  expect([await told, stop.unconfirmed, stop.cut.aborted, asked.length]).toEqual([false, true, true, 1]);
});

test("an INSERT is let go, and nothing is asked", async () => {
  const { stop, asked } = stopping(() => undefined, "insert");
  stop.sending();
  const told = stop.stop("cancelled");
  await pass(50);
  expect([await told, stop.unconfirmed, stop.cut.aborted, asked]).toEqual([false, true, true, []]);
});

test("a statement that changes something is ended, and never said to have been, unless it was not sent", async () => {
  const { stop, asked } = stopping(() => undefined, "other");
  stop.sending();
  stop.reading();
  const told = stop.stop("cancelled");
  await pass(50);
  expect([await told, stop.unconfirmed, asked]).toEqual([false, false, [KILL]]);

  const refused = stopping(() => undefined, "other");
  refused.stop.sending();
  const answered = refused.stop.stop("cancelled");
  await pass(50);
  refused.stop.over(true, false);
  expect(await answered).toBe(false);

  for (const isSending of [true, false]) {
    const unsent = stopping(() => undefined, "other");
    if (isSending) unsent.stop.sending();
    const never = unsent.stop.stop("cancelled");
    if (isSending) unsent.stop.over(true, true);
    else unsent.stop.over(true);
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect(await never).toBe(true);
  }
});

test("the first reason stays, and a run that is over is not stopped", async () => {
  const { stop, asked } = stopping(() => undefined);
  stop.sending();
  stop.reading();
  const told = stop.stop("enough");
  expect(stop.stop("cancelled")).toBe(told);
  expect(stop.reason).toBe("enough");
  await pass(50);
  const late = stopping(() => undefined);
  late.stop.sending();
  late.stop.over(false);
  expect(await late.stop.stop("cancelled")).toBe(false);
  expect([late.stop.reason, late.asked, asked.length]).toEqual([undefined, [], 1]);
});
