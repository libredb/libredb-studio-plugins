/**
 * A write: begin, statement and commit, and every answer that is lost on the way. After each one the server is asked
 * how often it wrote, and that is held against what the user was told.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SpannerClient } from "../../src/client";
import { SpannerError } from "../../src/errors";
import { ResultBudget } from "../../src/part-decoder";
import type { RpcName } from "../../src/rpc";
import { Runs } from "../../src/runs";
import { Sessions } from "../../src/sessions";
import { readStatement } from "../../src/statement-kind";
import { runWrite, WRITE_SENTENCES as S } from "../../src/write";
import { type Fate, type Script, stopServers, table } from "../helpers/fake-spanner";
import { only, opened, refusalOf, rowsOf } from "../helpers/served";

afterEach(stopServers);

const INSERT = "INSERT INTO t (id) VALUES (1)";
/** The nth call of `name` meets `fate`. */
const at = (name: RpcName, fate: Fate, ...calls: number[]): Script => ({
  fate: (each, nth) => (each === name && calls.includes(nth) ? fate : undefined),
});

test("begins, sends the statement and commits, and answers the rows that changed", async () => {
  const { fake, execute, session } = await opened();
  const result = only(await execute(`${INSERT};`));
  expect(result.columns).toEqual([]);
  expect(result.rowCount).toBe(1);
  expect(fake.received.map(({ name }) => name)).toEqual(["BeginTransaction", "ExecuteStreamingSql", "Commit"]);
  const [begin, send, commit] = fake.received;
  expect(begin?.request.options).toMatchObject({ read_write: {} });
  expect(send?.request).toMatchObject({ sql: INSERT, seqno: "1", last_statement: true });
  expect(String(send?.request.transaction.id)).toBe("t1");
  expect(String(commit?.request.transaction_id)).toBe("t1");
  expect(fake.written).toEqual([INSERT]);
  expect(session.runs.size).toBe(0);
});

test("the rows of THEN RETURN are answered only behind the commit", async () => {
  const { fake, execute } = await opened({
    answer: () => [...table({ id: "INT64" }, [["7"]]), { stats: { row_count_exact: "1" } }],
  });
  const answer = await execute(`${INSERT} THEN RETURN id`);
  expect(fake.written).toHaveLength(1);
  expect(await rowsOf(answer)).toEqual([[7]]);
});

test("more than 16 MiB of returned rows is rolled back", async () => {
  const rows = Array.from({ length: 9 }, () => ["x".repeat(1_048_576)]);
  const { fake, execute } = await opened({ answer: () => table({ t: "STRING" }, rows) });
  expect(await refusalOf(execute(`${INSERT} THEN RETURN t`))).toEqual({
    kind: "byte-budget-refusal",
    message: S.returned,
  });
  expect(fake.written).toEqual([]);
  expect(fake.count("Rollback")).toBe(1);
  expect(fake.open).toBe(0);
});

test("a fault of the text is rolled back and told with its place", async () => {
  const { fake, execute } = await opened(
    at("ExecuteStreamingSql", { status: 3, details: "Table not found: t [at 1:13]" }, 1),
  );
  expect(await refusalOf(execute(INSERT))).toEqual({
    kind: "query",
    message: "Table not found: t. Nothing was written.",
    position: 13,
  });
  expect(fake.open).toBe(0);
  expect(fake.count("DeleteSession")).toBe(0);
});

test("the limit of mutations comes with what to do", async () => {
  const { execute } = await opened(
    at("Commit", { status: 3, details: "The transaction contains too many mutations" }, 1),
  );
  expect((await refusalOf(execute(INSERT))).message).toContain(S.mutations);
});

describe("an aborted transaction", () => {
  const aborted = { status: 10, details: "Transaction aborted" };

  test.each(["ExecuteStreamingSql", "Commit"] as const)("at %s is run again and writes once", async (name) => {
    const { fake, execute } = await opened(at(name, aborted, 1, 2));
    await execute(INSERT);
    expect(fake.written).toEqual([INSERT]);
    expect(fake.count("BeginTransaction")).toBe(3);
  });

  test("is run again no sooner than the server asks for", async () => {
    // RetryInfo of 5 s, of which the test's pace leaves a hundredth.
    const retry = Buffer.from("0a0408051000", "hex");
    const type = Buffer.from("type.googleapis.com/google.rpc.RetryInfo");
    const any = Buffer.concat([Buffer.from([0x0a, type.length]), type, Buffer.from([0x12, retry.length]), retry]);
    const trailers = { "grpc-status-details-bin": Buffer.concat([Buffer.from([0x1a, any.length]), any]) };
    const { fake, execute } = await opened(at("Commit", { ...aborted, trailers }, 1));
    const started = performance.now();
    await execute(INSERT);
    expect(performance.now() - started).toBeGreaterThan(45);
    expect(fake.written).toEqual([INSERT]);
  });

  test("four times is told, with nothing written", async () => {
    const { fake, execute, session } = await opened(at("Commit", aborted, 1, 2, 3, 4, 5));
    expect(await refusalOf(execute(INSERT))).toEqual({ kind: "query", message: S.aborted });
    expect(fake.count("BeginTransaction")).toBe(4);
    expect(fake.written).toEqual([]);
    expect(session.runs.size).toBe(0);
  });
});

/**
 * What is there after a lost answer. "made" is a write that is told as made and is there once, "nothing" one that is
 * told as not made and is not there, and "unknown" is told as not known, whatever is there.
 */
describe("a lost answer", () => {
  const LOST = [
    ["BeginTransaction", "before", "nothing", 0],
    ["BeginTransaction", "after", "nothing", 0],
    ["ExecuteStreamingSql", "before", "nothing", 0],
    ["ExecuteStreamingSql", "after", "nothing", 0],
    ["Commit", "before", "made", 1],
    ["Commit", "after", "made", 1],
  ] as const;

  test.each(LOST)("of %s, lost %s it was carried out", async (name, lose, told, writes) => {
    const { fake, execute, session } = await opened(at(name, { lose }, 1));
    if (told === "made") await execute(INSERT);
    else {
      const { kind, message } = await refusalOf(execute(INSERT));
      expect(kind).toBe("connection");
      expect(message).not.toContain("may have been made");
    }
    await Bun.sleep(20);
    expect(fake.written).toHaveLength(writes);
    expect(fake.open).toBe(0);
    expect(session.runs.size).toBe(0);
  });

  test.each(["before", "after"] as const)("of both commits, each lost %s, is told as not known", async (lose) => {
    const { fake, execute, session } = await opened(at("Commit", { lose }, 1, 2));
    expect(await refusalOf(execute(INSERT))).toEqual({ kind: "connection", message: S.unknown });
    await Bun.sleep(20);
    expect(fake.count("Commit")).toBe(2);
    expect(fake.count("BeginTransaction")).toBe(1);
    expect(fake.written).toHaveLength(lose === "after" ? 1 : 0);
    expect(fake.open).toBe(0);
    expect(session.runs.size).toBe(0);
  });

  /** Nothing but a success of the second commit says what became of the first. */
  test.each([
    [10, "Transaction aborted"],
    [5, "Transaction not found"],
    [5, "Session not found: x"],
    [9, "Failed"],
    [7, "Denied"],
    [16, "Unauthenticated"],
    [3, "Invalid"],
    [13, ""],
    [4, "Deadline"],
  ])("of a commit that was made, with status %d to the second one, holds one write", async (status, details) => {
    const { fake, execute } = await opened({
      fate: (name, nth) => (name !== "Commit" ? undefined : nth === 1 ? { lose: "after" } : { status, details }),
    });
    expect(await refusalOf(execute(INSERT))).toEqual({ kind: "connection", message: S.unknown });
    await Bun.sleep(20);
    expect(fake.count("Commit")).toBe(2);
    expect(fake.count("BeginTransaction")).toBe(1);
    expect(fake.written).toEqual([INSERT]);
  });

  test.each([1, 2, 4, 8, 12, 13, 14])("counts status %d to a commit as a lost one", async (status) => {
    const { fake, execute } = await opened(at("Commit", { status }, 1));
    await execute(INSERT);
    expect(fake.count("Commit")).toBe(2);
    expect(fake.written).toEqual([INSERT]);
  });
});

test("a session that is gone before the transaction began is replaced once", async () => {
  const { fake, execute } = await opened(at("BeginTransaction", { status: 5, details: "Session not found: x" }, 1));
  await execute(INSERT);
  expect(fake.written).toEqual([INSERT]);
  expect(fake.count("CreateSession")).toBe(1);
});

describe("a stop that comes between two calls", () => {
  /** The lane over a client that stops the run at the call `stopAt`, and answers it. */
  const stoppedAt = async (stopAt: string, commits: readonly ("ok" | "lost")[] = ["ok"]) => {
    const run = new Runs().start("run");
    const calls: string[] = [];
    const reach = (name: string): void => {
      calls.push(name);
      if (name === stopAt || `${name} ${calls.filter((each) => each === name).length}` === stopAt) run.stop("cancel");
    };
    const client = {
      call: async (name: string) => {
        reach(name);
        const nth = calls.filter((each) => each === name).length - 1;
        if (name === "Commit" && commits[nth] === "lost") throw new SpannerError("connection", "Lost.", { code: 14 });
        return name === "CreateSession" ? { name: "s" } : { id: Buffer.from("t"), done: true };
      },
      stream: () => ({ read: async () => reach("end of the statement"), cancel: () => undefined }),
    } as unknown as SpannerClient;
    const answer = await runWrite({
      client,
      run,
      sessions: new Sessions({ client, databaseName: "d", role: undefined }),
      statement: readStatement(INSERT, "g"),
      page: { unlimited: true },
      deadline: Date.now() + 10_000,
      budgetFor: () => new ResultBudget(),
      pace: 0,
    }).catch((error: unknown) => error);
    return { calls, answer, stopped: await run.cancel() };
  };

  test("behind the statement sends no commit", async () => {
    const { calls, answer, stopped } = await stoppedAt("end of the statement");
    expect(calls).toEqual(["CreateSession", "BeginTransaction", "end of the statement", "Rollback", "DeleteSession"]);
    expect(answer).toMatchObject({ message: S.rolledBack });
    expect(stopped).toBe(true);
  });

  test("at the start of the session begins no transaction", async () => {
    const { calls, stopped } = await stoppedAt("CreateSession");
    expect(calls).not.toContain("BeginTransaction");
    expect(stopped).toBe(true);
  });

  test("at the second commit is told as what that one says", async () => {
    const made = await stoppedAt("Commit 2", ["lost", "ok"]);
    expect(made.answer).toMatchObject({ warnings: [{ message: S.made }] });
    expect(made.stopped).toBe(false);
    const lost = await stoppedAt("Commit 2", ["lost", "lost"]);
    expect(lost.answer).toMatchObject({ message: S.onItsWay });
    expect(lost.stopped).toBe(false);
    expect(lost.calls.filter((name) => name === "Commit")).toHaveLength(2);
  });
});

test("a transaction that did not begin says that nothing was written", async () => {
  for (const [status, message] of [
    [14, "The emulator could not be reached. Nothing was written."],
    [7, "Denied. Nothing was written."],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other.
    const { fake, execute } = await opened(at("BeginTransaction", { status, details: "Denied" }, 1));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusalOf(execute(INSERT))).message).toBe(message);
    expect(fake.written).toEqual([]);
  }
});

test("an answer that ends within a row is rolled back and not committed", async () => {
  const [head] = table({ id: "INT64", t: "STRING" }, [["7", "x"]]);
  const { fake, execute } = await opened({
    answer: () => [{ ...head, values: (head?.values ?? []).slice(0, 1) }],
  });
  const { message } = await refusalOf(execute(`${INSERT} THEN RETURN id, t`));
  expect(message).toBe("Spanner's answer ended before its last row was whole. Nothing was written.");
  expect(fake.count("Commit")).toBe(0);
  expect(fake.written).toEqual([]);
  expect(fake.open).toBe(0);
});

test("the session of a commit nobody knows the end of is given to no other statement", async () => {
  const gate = Promise.withResolvers<undefined>();
  const it = await opened({
    fate: (name, nth) =>
      name === "Commit" && nth === 1 ? { lose: "after" } : name === "Rollback" ? gate.promise : undefined,
  });
  const caller = new AbortController();
  const told = refusalOf(it.execute(INSERT, { runId: "run" }, { signal: caller.signal }));
  while (it.fake.count("Commit") === 0) {
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(0);
  }
  caller.abort();
  expect((await told).message).toBe(S.onItsWay);
  await it.execute("SELECT 1");
  const [first] = it.fake.received.filter(({ name }) => name === "Commit");
  const [query] = it.fake.received.filter(
    ({ name, request }) => name === "ExecuteStreamingSql" && request.sql === "SELECT 1",
  );
  expect(query?.request.session).not.toBe(first?.request.session);
  gate.resolve(undefined);
});

test("a commit nobody knows the end of is followed by a rollback, before its session goes", async () => {
  const { fake, execute, close } = await opened(at("Commit", { lose: "before" }, 1, 2));
  expect((await refusalOf(execute(INSERT))).message).toBe(S.unknown);
  await close();
  const ends = fake.received.map(({ name }) => name).filter((name) => name === "Rollback" || name === "DeleteSession");
  expect(ends[0]).toBe("Rollback");
  expect(fake.open).toBe(0);
  expect(fake.written).toEqual([]);
});

test.each<[string, Fate]>([
  ["lost", { lose: "before" }],
  ["not allowed", { status: 7, details: "Denied" }],
  ["not signed in", { status: 16, details: "Who?" }],
])("a rollback that is %s is not told as confirmed, and nothing is written", async (_, fate) => {
  const it = await opened({
    answer: () => ["hold"],
    fate: (name) => (name === "Rollback" ? fate : undefined),
  });
  const told = refusalOf(it.execute(INSERT, { runId: "run" }));
  while (it.fake.count("ExecuteStreamingSql") === 0) {
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(1);
  }
  expect(await it.cancel("run")).toBe(false);
  expect(await told).toEqual({
    kind: "query",
    message: "Spanner did not confirm the rollback. Nothing was written.",
  });
  await it.close();
  expect(it.fake.written).toEqual([]);
  expect(it.fake.open).toBe(0);
});

test("a rollback of a transaction the server has ended by itself is confirmed", async () => {
  const it = await opened({
    answer: () => ["hold"],
    fate: (name) => (name === "Rollback" ? { status: 10, details: "Transaction aborted" } : undefined),
  });
  const told = refusalOf(it.execute(INSERT, { runId: "run" }));
  while (it.fake.count("ExecuteStreamingSql") === 0) {
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(1);
  }
  expect(await it.cancel("run")).toBe(true);
  expect((await told).message).toBe(S.rolledBack);
});
