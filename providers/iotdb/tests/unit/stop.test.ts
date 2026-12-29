/** A stop at the edges of a run's end; every other stage is tested over a server (tests/integration/stop.test.ts). */
import { expect, test } from "bun:test";
import type { Session, StatementAnswer } from "../../src/session";
import { StoppableRun } from "../../src/stop";

test("a run that is over is not told to be stopped, and nothing is asked of the server", async () => {
  let ended = 0;
  const session: Session = {
    precision: "ms",
    statement: async () => ({ done: true }),
    part: () => Promise.reject(new Error("no part follows")),
    end: () => void (ended += 1),
  };
  const openSecond = () => Promise.reject(new Error("no second session is opened"));
  const run = new StoppableRun({ mark: "", writes: true, openSecond });
  expect(await run.send(session, "flush", { fetchSize: 1, timeoutMs: 1_000 })).toEqual({ done: true });
  expect(await run.stop("cancelled")).toBe(false);
  expect(ended).toBe(0);
});

test("a result whose last part came is not stopped, whether that was its first part or a later one", async () => {
  const head = { id: BigInt(7), statement: "", columns: [], first: { blocks: [], more: false } };
  let ended = 0;
  const reading = async (parts: number) => {
    const session: Session = {
      precision: "ms",
      statement: async (_, { onSent }) => {
        onSent?.();
        return { head: { ...head, first: { blocks: [], more: parts > 1 } } };
      },
      part: async () => ({ blocks: [], more: false }),
      end: () => void (ended += 1),
    };
    const openSecond = () => Promise.reject(new Error("no second session is opened"));
    const run = new StoppableRun({ mark: "", writes: false, openSecond });
    await run.send(session, "select a", { fetchSize: 1, timeoutMs: 1_000 });
    if (parts > 1) await run.part(1);
    return run;
  };
  for (const parts of [1, 2]) expect(await (await reading(parts)).stop("cancelled")).toBe(false);
  expect(ended).toBe(0);
});

test("a second session that opens once the statement has answered is closed, and asked nothing", async () => {
  const [statement, second] = [Promise.withResolvers<StatementAnswer>(), Promise.withResolvers<Session>()];
  const session = (answer: Promise<StatementAnswer>, onEnd: () => void): Session => ({
    precision: "ms",
    statement: (_, { onSent }) => {
      onSent?.();
      return answer;
    },
    part: () => Promise.reject(new Error("no part follows")),
    end: onEnd,
  });
  const run = new StoppableRun({ mark: "", writes: true, openSecond: () => second.promise });
  const sent = run.send(
    session(statement.promise, () => {}),
    "flush",
    { fetchSize: 1, timeoutMs: 1_000 },
  );
  const told = run.stop("cancelled");
  statement.resolve({ done: true });
  expect(await sent).toEqual({ done: true });
  expect(await told).toBe(false);
  let ended = 0;
  const late = session(new Promise(() => {}), () => void (ended += 1));
  second.resolve(late);
  await Bun.sleep(1);
  expect(ended).toBe(1);
});
