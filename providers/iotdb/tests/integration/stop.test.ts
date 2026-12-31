/** A stop in every stage of a run: what the server is asked, what the run is told and what the cancel answers. */
import { describe, expect, jest, spyOn, test } from "bun:test";
import { type FakeAnswer, type FakeOptions, type FakePart, KILLED } from "../helpers/fake-iotdb";
import { databaseOf, opened, provider, until } from "../helpers/record";
import { callContext, type Opening, openContext, readAll, refusalOf } from "../helpers/served";

/* oxlint-disable no-await-in-loop -- one server after the other, and one part after the other. */

const WRITE = "insert into root.x(time, a) values (1, 1)";
const READ = "select a from root.x";
const ENDED = "The server ended the statement.";
const STAYS = " Rows it stored stay.";
const MAY_HAVE_RUN = " The statement may have been carried out. Look at the data before you run it again.";
const NOT_CONFIRMED = "The server did not confirm the cancel.";

/** Runs `statement` against a server that answers it `answer`, and waits until it is out. */
async function running(
  answer: FakeAnswer | "own",
  {
    opening,
    statement = READ,
    ...options
  }: FakeOptions & { readonly opening?: Opening; readonly statement?: string } = {},
) {
  const connection = await opened(
    {
      ...options,
      answer: (sql, session) => (sql === statement && answer !== "own" ? answer : options.answer?.(sql, session)),
    },
    opening,
  );
  const controller = new AbortController();
  const run = connection.execute(statement, { runId: "run", signal: controller.signal }).then(readAll);
  run.catch(() => {});
  await until(() => connection.asked().includes(statement));
  return {
    ...connection,
    run,
    cancel: (runId = "run") => connection.cancel(runId),
    abort: (reason?: unknown) => controller.abort(reason),
    kills: () => connection.asked().filter((sql) => sql.startsWith("KILL")),
    lookups: () => connection.asked().filter((sql) => sql === "SHOW QUERIES"),
  };
}

const numbers = (parts: Iterable<FakePart>): FakeAnswer => ({ columns: [{ name: "n", type: "INT32" }], parts });

describe("a statement the server works on is ended there", () => {
  for (const [statement, message] of [
    [READ, ENDED],
    [WRITE, `${ENDED}${STAYS}`],
  ] as const) {
    test(`by a cancel and an abort in every order: ${statement}`, async () => {
      for (const order of ["cancel", "cancel abort", "abort cancel", "abort"]) {
        const { run, cancel, abort, kills, server } = await running("running", { statement });
        const answers: Promise<{ readonly cancelled: boolean }>[] = [];
        for (const step of order.split(" ")) {
          if (step === "abort") abort();
          else answers.push(cancel());
        }
        expect(await Promise.all(answers)).toEqual(answers.map(() => ({ cancelled: true })));
        expect(await refusalOf(run)).toEqual({ kind: "cancelled", message });
        expect([order, kills().length, server.running.size]).toEqual([order, 1, 0]);
        await until(() => server.open() === 0);
      }
    });
  }

  test("by its time, and that is told as a timeout", async () => {
    const message = "The statement took longer than its time, and the server ended it.";
    const own = await running("running", { opening: { statementTimeoutMs: 80 } });
    expect(await refusalOf(own.run)).toEqual({ kind: "timeout", message });
    const host = await running("running", { statement: WRITE });
    host.abort(new DOMException("over", "TimeoutError"));
    expect(await refusalOf(host.run)).toEqual({ kind: "timeout", message: `${message}${STAYS}` });
  });

  test("by the server itself where its time was over there first", async () => {
    const { run, kills } = await running({ code: 720, message: "timeout" }, { statement: WRITE });
    expect(await refusalOf(run)).toEqual({
      kind: "timeout",
      message: `The statement took longer than its time, and the server ended it.${STAYS}`,
    });
    expect(kills()).toEqual([]);
  });

  test("once it is on the list, which may take a while, under the names of either model", async () => {
    for (const spelling of ["camel", "snake"] as const) {
      const { run, cancel, lookups } = await running("running", { hiddenFor: 3, spelling });
      expect(await cancel()).toEqual({ cancelled: true });
      expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: ENDED });
      expect(lookups().length).toBeGreaterThanOrEqual(4);
    }
  });

  test("in a page it was asked for later, and says that its rows are no longer read", async () => {
    const { run, cancel, server, kills } = await running(numbers([[[[1]]], "running"]));
    await until(() => server.running.size === 1);
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled, and its rows are no longer read.",
    });
    expect(kills()).toHaveLength(1);
  });

  test("on a session without the connection's database, which the statement may be dropping", async () => {
    const { run, cancel, server } = await running("running", {
      opening: { engine: "iotdbtable", connection: { database: "plant" } },
      statement: "drop database plant",
      answer: (sql) =>
        sql === "SHOW DATABASES"
          ? { columns: [{ name: "Database", type: "TEXT" }], parts: [[[["plant"]]]] }
          : undefined,
    });
    await cancel();
    await refusalOf(run);
    expect(server.sessions.map(databaseOf)).toEqual(["plant", "plant", undefined]);
  });
});

test("two runs of one text at once are told apart by their marks", async () => {
  const { execute, cancel, server, asked } = await opened({ answer: (sql) => (sql === READ ? "running" : undefined) });
  const runs = ["one", "two"].map((runId) => execute(READ, { runId }));
  const told = runs.map(refusalOf);
  await until(() => server.running.size === 2);
  const [first, second] = [...server.running].map(([id, { sql }]) => ({ id, sql }));
  expect(first!.sql).not.toBe(second!.sql);
  expect(await cancel("two")).toEqual({ cancelled: true });
  expect([...server.running.keys()]).toEqual([first!.id]);
  expect(asked().filter((sql) => sql.startsWith("KILL"))).toEqual([`KILL QUERY '${second!.id}'`]);
  await cancel("one");
  expect((await Promise.all(told)).map(({ kind }) => kind)).toEqual(["cancelled", "cancelled"]);
});

test("a statement of another connection with the same text is not ended", async () => {
  const { execute, cancel, server, handle } = await opened({ answer: (sql) => (sql === READ ? "running" : undefined) });
  const other = await provider.open(openContext(server.port));
  const page = { limit: 10, offset: 0 };
  const theirs = refusalOf(
    provider.console!.execute(other.handle, { statement: READ, page, runId: "run" }, callContext()),
  );
  const mine = refusalOf(execute(READ, { runId: "run" }));
  await until(() => server.running.size === 2);
  expect(await cancel("run")).toEqual({ cancelled: true });
  expect((await mine).kind).toBe("cancelled");
  expect(server.running.size).toBe(1);
  await provider.console!.cancel!(other.handle, { runId: "run" }, callContext());
  expect((await theirs).kind).toBe("cancelled");
  await provider.close(handle, callContext());
});

describe("a stop in front of the statement sends none", () => {
  test("while the session is being opened, and nothing is looked for", async () => {
    for (const how of ["cancel", "abort"]) {
      let isQuiet = false;
      const { execute, cancel, server, asked } = await opened({ signIn: () => (isQuiet ? "silent" : undefined) });
      isQuiet = true;
      const controller = new AbortController();
      const run = refusalOf(execute(WRITE, { runId: "run", signal: controller.signal }));
      await until(() => server.sessions.length === 2);
      if (how === "cancel") expect(await cancel("run")).toEqual({ cancelled: true });
      else controller.abort();
      expect(await run).toEqual({ kind: "cancelled", message: "The statement was cancelled before it was sent." });
      expect(asked()).toEqual([]);
      await until(() => server.open() === 0);
      expect(server.sessions).toHaveLength(2);
    }
  });
});

test("a stop between two parts lets the result go at once, and asks nothing of a second session", async () => {
  const { execute, cancel, server } = await opened({ answer: () => numbers([[[[1]]], [[[2]]], [[[3]]]]) });
  const [result] = (await execute("select n from root.x", { runId: "run" })).results;
  expect(await cancel("run")).toEqual({ cancelled: true });
  const next = () => result!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
  // The rows of the part that had come are there all the same.
  expect((await next()).rows).toEqual([[1]]);
  expect((await refusalOf(next())).kind).toBe("cancelled");
  await result!.close();
  await until(() => server.open() === 0);
  expect(server.sessions).toHaveLength(2);
  expect(server.sessions[1]!.calls).toContain("closeOperation");
});

test("a write that answers rows says at a stop between two parts that what it stored stays", async () => {
  const { execute, cancel } = await opened({ answer: () => numbers([[[[1]]], [[[2]]]]) });
  const [result] = (await execute("select a into root.y(a) from root.x", { runId: "run" })).results;
  await cancel("run");
  const next = () => result!.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 });
  await next();
  expect((await refusalOf(next())).message).toBe(
    `The statement was cancelled, and its rows are no longer read.${STAYS}`,
  );
  await result!.close();
});

describe("a cancel is not said to have worked where it did not", () => {
  test("a write that finished first is answered as one", async () => {
    const { promise: answered, resolve: finish } = Promise.withResolvers<FakeAnswer>();
    const { run, cancel, kills, lookups } = await running("own", {
      statement: WRITE,
      answer: (sql) => (sql === WRITE ? answered : undefined),
      hiddenFor: 1_000,
    });
    const answer = cancel();
    await until(() => lookups().length > 0);
    finish("done");
    expect(await answer).toEqual({ cancelled: false });
    expect(await run).toEqual({ rows: [], warnings: [] });
    expect(kills()).toEqual([]);
  });

  test("a read whose first rows came instead is ended behind them", async () => {
    const { promise: answered, resolve: finish } = Promise.withResolvers<FakeAnswer>();
    const { run, cancel, lookups } = await running("own", {
      answer: (sql) => (sql === READ ? answered : undefined),
      hiddenFor: 1_000,
    });
    const answer = cancel();
    await until(() => lookups().length > 0);
    finish(numbers([[[[1]]], [[[2]]]]));
    expect(await answer).toEqual({ cancelled: true });
    expect((await refusalOf(run)).kind).toBe("cancelled");
  });

  test("a user who may not end statements is told, and what may still happen", async () => {
    const mayNot = { code: 803, message: "please add privilege MAINTAIN" };
    for (const options of [{ kill: mayNot }, { list: mayNot }]) {
      const read = await running("running", options);
      expect(await read.cancel()).toEqual({ cancelled: false });
      expect((await refusalOf(read.run)).message).toMatch(
        /^This user may not end statements on this server\. The statement ends by itself after \d+ s at the latest\.$/,
      );
      const write = await running("running", { ...options, statement: WRITE });
      expect(await write.cancel()).toEqual({ cancelled: false });
      expect(await refusalOf(write.run)).toEqual({
        kind: "connection",
        message: `This user may not end statements on this server.${MAY_HAVE_RUN}`,
      });
    }
  });

  test("nor where the second session cannot be opened", async () => {
    let signedIn = 0;
    const { run, cancel, kills } = await running("running", {
      statement: WRITE,
      signIn: () => {
        signedIn += 1;
        return signedIn < 3 ? undefined : { code: 801, message: "Authentication failed" };
      },
    });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(await refusalOf(run)).toEqual({ kind: "connection", message: `${NOT_CONFIRMED}${MAY_HAVE_RUN}` });
    expect([signedIn, kills().length]).toEqual([3, 0]);
  });

  test("nor where the server never answers the stop, or lists the statement under no id of its own", async () => {
    for (const options of [{ hiddenFor: 1_000_000 }, { queryId: "1'; DROP DATABASE root.x; --" }]) {
      const { run, cancel, kills, lookups, server } = await running("running", { ...options, statement: WRITE });
      jest.useFakeTimers();
      let answer: Promise<unknown>;
      try {
        answer = cancel();
        for (let waited = 0; lookups().length < 3; waited += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          if (waited % 50 === 49) jest.advanceTimersByTime(60);
        }
        jest.advanceTimersByTime(10_000);
      } finally {
        jest.useRealTimers();
      }
      expect(await answer).toEqual({ cancelled: false });
      expect(await refusalOf(run)).toEqual({ kind: "connection", message: `${NOT_CONFIRMED}${MAY_HAVE_RUN}` });
      expect(kills()).toEqual([]);
      await until(() => server.open() === 0);
    }
  });

  test("a statement that ended between the look and the kill is looked for again", async () => {
    let asked = 0;
    const { run, cancel } = await running("running", {
      answer: (sql) => {
        if (!sql.startsWith("KILL") || asked > 0) return undefined;
        asked += 1;
        return { code: 714, message: "No such query" };
      },
    });
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: ENDED });
  });

  test("a run of another name, and one that is over, are not stopped", async () => {
    const { run, cancel } = await running("done", { statement: WRITE });
    await run;
    expect(await cancel("another")).toEqual({ cancelled: false });
    expect(await cancel()).toEqual({ cancelled: false });
  });
});

describe("only a stop of this side starts one", () => {
  test("a connection that breaks is told as open for a write, and nothing is sent behind it", async () => {
    for (const [statement, rest] of [
      [READ, ""],
      [WRITE, MAY_HAVE_RUN],
    ] as const) {
      const { run, cancel, asked } = await running("broken", { statement });
      expect(await refusalOf(run)).toEqual({
        kind: "connection",
        message: `The connection broke off before the server answered.${rest}`,
      });
      expect(await cancel()).toEqual({ cancelled: false });
      expect(asked()).toEqual([statement]);
    }
  });

  test("somebody else's kill is told as theirs", async () => {
    const { run, server } = await running("running");
    await until(() => server.running.size === 1);
    const [[id, statement] = []] = server.running;
    server.running.delete(id!);
    statement!.answer(KILLED);
    expect(await refusalOf(run)).toEqual({
      kind: "cancelled",
      message: "Somebody ended the statement on the server.",
    });
  });
});

test("no timer of the run or of its stop is left", async () => {
  const [set, cleared] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "clearTimeout")];
  try {
    const { run, cancel } = await running("running", { opening: { statementTimeoutMs: 9_000 } });
    await cancel();
    await refusalOf(run);
    const gone = new Set<unknown>(cleared.mock.calls.map(([timer]) => timer));
    const long = set.mock.calls.flatMap(([, ms], at) =>
      ms === 9_000 || ms === 10_000 ? [{ ms, left: !gone.has(set.mock.results[at]!.value) }] : [],
    );
    expect(new Set(long.map(({ ms }) => ms))).toEqual(new Set([9_000, 10_000]));
    expect(long.filter(({ left }) => left)).toEqual([]);
  } finally {
    set.mockRestore();
    cleared.mockRestore();
  }
});
