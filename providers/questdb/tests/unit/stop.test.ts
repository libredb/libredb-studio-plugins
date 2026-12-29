/**
 * The stop of one statement, over a server whose answers a test scripts: what is asked of it in which order, and when
 * the stop says that it ended the run. The clock is the test's own.
 */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { Answer, Client, QuestdbRequest } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { lookupOf } from "../../src/mark";
import { createStop } from "../../src/stop";

const MARK = "/* libredb-0123456789abcdef */ ";
const ids = (...found: readonly unknown[]): Answer => ({
  body: { columns: [{ name: "query_id", type: "LONG" }], dataset: found.map((id) => [id]) },
  bytes: 1,
});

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

/** A stop, and the statements its server is asked, each answered by `answer`. */
function stopping(answer: (sql: string, at: number) => Answer | Error | undefined, readOnly = false) {
  const asked: string[] = [];
  const client = {
    async sendStop({ sql = "" }: QuestdbRequest, { timeoutMs }: { readonly timeoutMs: number }): Promise<Answer> {
      asked.push(sql);
      const given = answer(sql, asked.length);
      if (given instanceof Error) throw given;
      if (given !== undefined) return given;
      return new Promise((_, end) => setTimeout(() => end(new Error("no answer in time")), timeoutMs));
    },
  } as unknown as Client;
  return { stop: createStop(client, MARK, readOnly), asked };
}

test("a statement that was not sent is ended without a word to the server", async () => {
  const { stop, asked } = stopping(() => ids("1"));
  const told = stop.stop("cancelled");
  expect([stop.unsent.aborted, stop.cut.aborted, stop.reason]).toEqual([true, false, "cancelled"]);
  stop.over(true);
  expect(await told).toBe(true);
  await pass(500);
  expect(asked).toEqual([]);
});

test("a sent statement that still waits for a socket ends at once, and nothing is looked for", async () => {
  const { stop, asked } = stopping(() => ids("1"));
  stop.sending();
  stop.unsent.addEventListener("abort", () => stop.over(true));
  expect(await stop.stop("cancelled")).toBe(true);
  await pass(500);
  expect(asked).toEqual([]);
});

test("a write is looked for until it is there, ended by its id, and asked again until it has answered", async () => {
  const { stop, asked } = stopping((sql, at) => {
    if (sql.startsWith("CANCEL")) return new QuestdbError("query", "query to cancel not found in registry");
    return at < 4 ? ids() : ids("77");
  });
  stop.sending();
  const told = stop.stop("cancelled");
  await pass(450);
  expect(asked.slice(0, 5)).toEqual([...Array.from({ length: 4 }, () => lookupOf(MARK)), "CANCEL QUERY 77"]);
  expect(asked.slice(5, 7)).toEqual([lookupOf(MARK), "CANCEL QUERY 77"]);
  expect(stop.cut.aborted).toBe(false);
  stop.over(true);
  expect(await told).toBe(true);
  const { length } = asked;
  await pass(500);
  expect(asked).toHaveLength(length);
});

test("a write that finished first was not ended by the stop", async () => {
  const { stop } = stopping(() => ids());
  stop.sending();
  const told = stop.stop("cancelled");
  await pass(150);
  stop.over(false);
  expect(await told).toBe(false);
  expect(stop.unconfirmed).toBe(false);
});

test("two stops are one, with the first reason", async () => {
  const { stop, asked } = stopping(() => ids("1"));
  stop.sending();
  const told = [stop.stop("timeout"), stop.stop("cancelled")];
  await pass(0);
  jest.advanceTimersByTime(1);
  await pass(0);
  expect(asked).toEqual([lookupOf(MARK), "CANCEL QUERY 1"]);
  expect(stop.reason).toBe("timeout");
  stop.over(true);
  expect(await Promise.all(told)).toEqual([true, true]);
  expect(await stop.stop("cancelled")).toBe(true);
});

test.each([
  ["a read-only connection", true, (stop: ReturnType<typeof createStop>) => stop.sending()],
  [
    "a statement whose rows come",
    false,
    (stop: ReturnType<typeof createStop>) => {
      stop.sending();
      stop.reading();
    },
  ],
] as const)("%s is ended by closing its connection", async (_name, readOnly, reach) => {
  const { stop, asked } = stopping(() => ids("1"), readOnly);
  reach(stop);
  void stop.stop("cancelled");
  expect(stop.cut.aborted).toBe(true);
  await pass(300);
  expect(asked).toEqual([]);
});

test("rows nobody reads now are ended all the same, and the stop says so", async () => {
  const { stop } = stopping(() => ids());
  stop.sending();
  stop.reading();
  expect(await stop.stop("cancelled")).toBe(true);
});

test("rows that begin while a write is looked for close the connection", async () => {
  const { stop } = stopping(() => ids());
  stop.sending();
  void stop.stop("cancelled");
  await pass(150);
  expect(stop.cut.aborted).toBe(false);
  stop.reading();
  expect(stop.cut.aborted).toBe(true);
});

test("a server that takes no cancel takes no write either, so the connection is closed", async () => {
  const { stop } = stopping((sql) =>
    sql.startsWith("CANCEL")
      ? new QuestdbError("permission", "The server refuses to write: Query cancellation is disabled.")
      : ids("1"),
  );
  stop.sending();
  void stop.stop("cancelled");
  await pass(100);
  expect([stop.cut.aborted, stop.unconfirmed]).toEqual([true, false]);
});

test.each([
  ["never answers", () => undefined],
  ["fails each time", () => new Error("it failed")],
  ["answers no id", () => ids("1 OR 1", 7, null, "12345678901234567890")],
] as const)("a server that %s is given up on after ten seconds, and the end is told as open", async (_name, answer) => {
  const { stop, asked } = stopping(answer);
  stop.sending();
  void stop.stop("cancelled");
  await pass(9_800);
  expect([stop.cut.aborted, stop.unconfirmed]).toEqual([false, false]);
  await pass(500);
  expect([stop.cut.aborted, stop.unconfirmed]).toEqual([true, true]);
  expect(asked.every((sql) => sql === lookupOf(MARK))).toBe(true);
});

test("a stop of a run that is over answers what it came to, and asks nothing", async () => {
  const { stop, asked } = stopping(() => ids("1"));
  stop.sending();
  stop.over(false);
  expect(await stop.stop("cancelled")).toBe(false);
  expect([asked, stop.reason]).toEqual([[], undefined]);
});
