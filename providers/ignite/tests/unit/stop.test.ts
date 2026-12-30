/** The stop of a statement that is not handed over whole, which no server has carried out. */
import { expect, test } from "bun:test";
import { Reader } from "../../src/codec";
import { AnswerError, type IgniteError } from "../../src/errors";
import type { Session, StatementAnswer } from "../../src/session";
import { StoppableRun } from "../../src/stop";
import { NODE, part } from "../helpers/fake-ignite";

test("the connection ends with the statement on its way, and the run says that it was not sent", async () => {
  for (const reason of ["cancelled", "timeout"] as const) {
    const sent: string[] = [];
    const ended = Promise.withResolvers<StatementAnswer>();
    const session: Session = {
      node: NODE,
      statement(sql) {
        sent.push(sql);
        return ended.promise;
      },
      next: () => Promise.reject(new Error("nothing is read")),
      end: (why) => ended.reject(why),
    };
    const run = new StoppableRun({ read: false, answersRows: false, changesRows: true });
    const answer = run.send(session, "DELETE FROM T", 1).catch((error: IgniteError) => [error.kind, error.message]);
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    expect(await run.stop(reason)).toBe(true);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await answer).toEqual([
      reason,
      reason === "cancelled"
        ? "The statement was cancelled before it was sent."
        : "The time of the statement was over before it was sent.",
    ]);
    expect([sent, run.opening.aborted]).toEqual([["DELETE FROM T"], true]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await run.stop(reason)).toBe(true);
  }
});

test("a run that is over before its connection is there sends nothing", async () => {
  const run = new StoppableRun({ read: false, answersRows: false, changesRows: true });
  expect(await run.stop("cancelled")).toBe(true);
  const sent: string[] = [];
  const session = { node: NODE, statement: async (sql: string) => sent.push(sql) } as unknown as Session;
  await expect(run.send(session, "DELETE FROM T", 1)).rejects.toThrow("cancelled before it was sent");
  expect(sent).toEqual([]);
});

test("no kill is sent for a run that ended while it was looked for", async () => {
  const sent: string[] = [];
  const own = Promise.withResolvers<StatementAnswer>();
  const looked = Promise.withResolvers<StatementAnswer>();
  const session: Session = {
    node: NODE,
    statement(sql, { sent: told }) {
      sent.push(sql.split(" ")[0]!);
      told?.();
      return sent.length === 1 ? own.promise : looked.promise;
    },
    next: () => Promise.reject(new Error("nothing is read")),
    end: () => {},
  };
  const run = new StoppableRun({ read: false, answersRows: false, changesRows: true });
  const answer = run.send(session, "DELETE FROM T", 1);
  const stopped = run.stop("cancelled");
  const rows = part([[`${NODE}_7`]], false);
  own.resolve({ cursor: BigInt(1), columns: ["UPDATED"], part: new Reader(part([[BigInt(3)]], false)) });
  await answer;
  looked.resolve({ cursor: BigInt(1), columns: ["QUERY_ID"], part: new Reader(rows) });
  expect(await stopped).toBe(false);
  await Bun.sleep(10);
  expect(sent).toEqual(["DELETE", "SELECT"]);
});

test("a write that the server ended in its middle says that what it changed stays, and no other failure does", async () => {
  const failing = (options: ConstructorParameters<typeof StoppableRun>[0], error: IgniteError): Promise<string> => {
    const session = { node: NODE, statement: () => Promise.reject(error) } as unknown as Session;
    return new StoppableRun(options).send(session, "A", 1).then(
      () => "answered",
      (thrown: IgniteError) => `${thrown.kind}, ${thrown.code}: ${thrown.message}`,
    );
  };
  const write = { read: false, answersRows: false, changesRows: true };
  const midway = new AnswerError("query", "The statement divides by zero.", "22012");
  expect(await failing(write, midway)).toBe(
    "query, 22012: The statement divides by zero. Rows it changed before that stay.",
  );
  expect(await failing(write, new AnswerError("query", "The server said: some keys", "23000"))).toBe(
    "query, 23000: The server said: some keys. Rows it changed before that stay.",
  );
  const plain = "query, 22012: The statement divides by zero.";
  expect(await failing({ ...write, changesRows: false }, midway)).toBe(plain);
  expect(await failing(write, new AnswerError("query", midway.message, "22012", undefined, true))).toBe(plain);
});
