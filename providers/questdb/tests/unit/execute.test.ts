/** How a run ends over a client that a test scripts: what a stop is told as, and what is left behind. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { CallContext } from "@libredb/provider-sdk/calls";
import type { Client, StatementBounds } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

test.each([
  [true, "cancelled", "The statement was cancelled before it was sent. Nothing was run."],
  [
    false,
    "connection",
    "The server did not confirm the cancel, so the statement may still run there. Look for it under Sessions.",
  ],
] as const)("a write that never left (%p) is told as one", async (neverSent, kind, message) => {
  const client = {
    sendStop: () => Promise.reject(new QuestdbError("connection", "Nobody answers.")),
    sendForParts: (_: unknown, { signal }: StatementBounds) =>
      new Promise((_answer, end) =>
        signal.addEventListener("abort", () =>
          end(new QuestdbError("cancelled", "The request was cancelled.", { unsettled: true, neverSent })),
        ),
      ),
    worded: (error: unknown) => error,
  } as unknown as Client;
  const runs = createRuns();
  const session = {
    ...{ client, runs, readOnly: false, secretForms: [], statementTimeoutMs: undefined },
    functions: () => Promise.resolve([]),
  };
  const ctx = { deadline: Date.now() + 60_000, signal: new AbortController().signal } as unknown as CallContext;
  const failed = runStatement(session, { statement: "insert", page: { unlimited: true }, runId: "a" }, ctx).then(
    () => undefined,
    (error: unknown) => error,
  );
  const settle = async (): Promise<void> => {
    // oxlint-disable-next-line no-await-in-loop -- each turn lets the run go on.
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  };
  await settle();
  void runs.cancel("a", Date.now() + 60_000);
  for (let gone = 0; gone < 10_500; gone += 50) {
    // oxlint-disable-next-line no-await-in-loop -- each step of the clock lets the stop go on.
    await settle();
    jest.advanceTimersByTime(50);
  }
  expect(await failed).toMatchObject({ kind, message });
});

/** A session over a client that answers the statement with `sendForParts`. */
const sessionOver = (sendForParts: (request: unknown, bounds: StatementBounds) => Promise<unknown>) => ({
  ...{ runs: createRuns(), readOnly: false, secretForms: [], statementTimeoutMs: undefined },
  client: { sendForParts, worded: (error: unknown) => error } as unknown as Client,
  functions: () => Promise.resolve([]),
});
const INSERT = { statement: "insert", page: { unlimited: true } } as const;

test.each([
  [60_000, "cancelled", "The statement was cancelled before it was sent. Nothing was run."],
  [-1, "timeout", "The statement's time ended before it was sent. Nothing was run."],
] as const)(
  "a call that was over before it began, %d ms before its deadline, sends nothing",
  async (left, kind, message) => {
    const reasons: unknown[] = [];
    const session = sessionOver((_, { signalUntilSent }) => {
      reasons.push(signalUntilSent.aborted);
      return Promise.reject(new QuestdbError("cancelled", "Cancelled.", { unsettled: true, neverSent: true }));
    });
    const ctx = { deadline: Date.now() + left, signal: AbortSignal.abort() } as unknown as CallContext;
    const failed = await runStatement(session, INSERT, ctx).catch((error: unknown) => error);
    expect(failed).toMatchObject({ kind, message });
    expect(reasons).toEqual([true]);
  },
);

test("a run that ended, well or not, leaves no timer behind", async () => {
  const ctx = { deadline: Date.now() + 60_000, signal: new AbortController().signal } as unknown as CallContext;
  const parts: (Buffer | null)[] = [Buffer.from('{"ddl":"OK"}'), null];
  const answer = { status: 200, read: () => Promise.resolve(parts.shift()), close: () => undefined };
  await runStatement(
    sessionOver(() => Promise.resolve(answer)),
    INSERT,
    ctx,
  );
  expect(jest.getTimerCount()).toBe(0);
  const refusing = sessionOver(() => Promise.reject(new QuestdbError("query", "It failed.", { status: 400 })));
  await expect(runStatement(refusing, INSERT, ctx)).rejects.toThrow("It failed.");
  expect(jest.getTimerCount()).toBe(0);
});
