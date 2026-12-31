/** One run over a session of the test's own: what is opened and sent, and what is let go of once the run is over. */
import { describe, expect, spyOn, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { IotdbError } from "../../src/errors";
import { runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";
import type { HeadColumn, Part, Session, StatementAnswer } from "../../src/session";
import { encodeBlock } from "../helpers/wire";

const COLUMNS: readonly HeadColumn[] = [{ name: "n", type: "INT32", place: 0 }];
const partOf = (more: boolean): Part => ({ blocks: [encodeBlock(COLUMNS, [[1], [2]])], more });
const rowsOf = (more: boolean): StatementAnswer => ({
  head: { id: BigInt(7), statement: "", columns: COLUMNS, first: partOf(more) },
});

function runner(answer: () => StatementAnswer) {
  const runs = createRuns();
  const controller = new AbortController();
  const { signal } = controller;
  const removed = spyOn(signal, "removeEventListener");
  let opened = 0;
  const sent: string[] = [];
  /** The result each end of the session let go of. */
  const ends: (bigint | undefined)[] = [];
  const session: Session = {
    precision: "ms",
    async statement(sql, { onSent }) {
      sent.push(sql);
      onSent?.();
      return answer();
    },
    part: async () => partOf(false),
    end: (_, head) => void ends.push(head?.id),
  };
  const run = (request: Partial<ExecuteRequest> = {}) =>
    runStatement({
      open: async () => {
        opened += 1;
        return session;
      },
      runs,
      dialect: "tree",
      readOnly: false,
      version: "2.0.12",
      precision: "ms",
      statementTimeoutMs: undefined,
      request: { statement: "select a from root.x", page: { limit: 10, offset: 0 }, runId: "run", ...request },
      ctx: { deadline: Date.now() + 60_000, signal },
    });
  return { run, runs, controller, removed, sent, ends, opened: () => opened };
}

const refused = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

describe("a run", () => {
  test("whose text is no single statement opens nothing", async () => {
    const { run, opened } = runner(() => rowsOf(false));
    const error = await refused(run({ statement: "show version; show version" }));
    expect(String(error)).toContain("one statement at a time");
    expect(opened()).toBe(0);
  });

  test("whose call is over before it began sends nothing", async () => {
    const { run, controller, sent } = runner(() => rowsOf(false));
    controller.abort();
    expect(await refused(run())).toMatchObject({ message: "The statement was cancelled before it was sent." });
    expect(sent).toEqual([]);
  });

  for (const [how, answer, message, let_go] of [
    ["answers no rows", () => ({ done: true }) as const, undefined, undefined],
    ["is read to its end", () => rowsOf(false), undefined, undefined],
    ["is closed before its end", () => rowsOf(true), undefined, BigInt(7)],
    [
      "fails",
      () => {
        throw new IotdbError("query", "No.");
      },
      "No.",
      undefined,
    ],
  ] as const) {
    test(`that ${how} leaves no name, no timer and no session behind`, async () => {
      const before = timers();
      const { run, runs, removed, ends } = runner(answer);
      const outcome = await run().then(
        async ({ results: [result] }) => {
          await result!.next({ maxRows: 1, maxBytes: 1_000, measure: () => 1 });
          await result!.close();
        },
        (error: unknown) => (error as Error).message,
      );
      expect(outcome).toBe(message);
      expect(ends).toStrictEqual([let_go]);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(timers()).toBe(before);
      // A run of the same name may come at once.
      runs.start("run", async () => true)();
    });
  }
});
