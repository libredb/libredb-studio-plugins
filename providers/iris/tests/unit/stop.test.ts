/** How a run ends before its time: found by its mark, ended on the server, and told by what its own answer says. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { Client } from "../../src/client";
import { irisProviderImpl } from "../../src/provider";
import { createStop, type Stop } from "../../src/stop";
import {
  type Answer,
  apiError,
  DONE,
  type FakeServer,
  page,
  runsUntilStopped,
  tableAnswer,
} from "../helpers/fake-server";
import { callContext, connected, openContext, type Opening, readAll, refusalOf, until } from "../helpers/served";

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

const SELECT = "SELECT a FROM t";
const UPDATE = "UPDATE t SET a = 1";
const ONE = tableAnswer({ columns: ["a INTEGER"], rows: [["1"]] }, 9);

async function running(statement: string, opening: Opening = {}, ended?: Answer, stays?: boolean) {
  const its: { server?: FakeServer } = {};
  const { handler, finish } = runsUntilStopped(() => its.server as FakeServer, ended, stays);
  const connection = await connected({ [statement]: handler }, opening);
  const { record, handle } = connection;
  its.server = connection.server;
  closing.push(connection.close);
  const execute = (more: Partial<ExecuteRequest> = {}, context = callContext()) =>
    record.console?.execute?.(
      handle,
      { statement, page: { offset: 0, limit: 10 }, runId: "run", ...more } as ExecuteRequest,
      context,
    );
  const cancel = () => record.console?.cancel?.(handle, { runId: "run" }, callContext());
  const isOut = async (count = 1): Promise<void> => {
    await until(() => connection.server.running.length >= count);
  };
  return { ...connection, execute, cancel, isOut, finish };
}

describe("a cancel", () => {
  test("finds the statement by its mark and ends it, and the run is told as the server tells it", async () => {
    const { server, execute, cancel, isOut } = await running(SELECT);
    const run = refusalOf(execute());
    await isOut();
    const [{ mark, process, id } = { mark: "", process: 0, id: 0 }] = server.running;
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await run).toEqual({ kind: "cancelled", message: "The server ended the statement." });
    expect(server.stopped()).toEqual([
      `SELECT c.ProcessID, c.SQLStatementID FROM INFORMATION_SCHEMA.CURRENT_STATEMENTS c JOIN INFORMATION_SCHEMA.STATEMENTS s ON s.Hash = c.StatementIndexHash WHERE s.Statement LIKE '%#TAG   ${mark}   *%'`,
      `CANCEL QUERY ${process} IDENTIFIED BY ${id}`,
    ]);
    expect(server.executed()).toEqual([SELECT]);
  });

  test.each([false, true])("of a write promises nothing of its changes, which may stay: %p", async (stays) => {
    const { server, execute, cancel, isOut } = await running(UPDATE, {}, undefined, stays);
    const run = refusalOf(execute());
    await isOut();
    expect(await cancel()).toEqual({ cancelled: true });
    // The answer is the same for both, so only the data can say which it was.
    expect(server.changed).toEqual(stays ? [UPDATE] : []);
    expect((await run).message).toBe(
      "The server ended the statement and takes its changes back, as a rule. Look at the data before you run it again.",
    );
  });

  test.each([
    ["UPDATE %NOJOURN t SET a = 1", undefined],
    ["CALL T.P()", undefined],
    [UPDATE, apiError("ERROR #5002: <EXTERNAL INTERRUPT>x", 5_002)],
  ])("of %s says that its changes may stay", async (statement, ended) => {
    const { execute, cancel, isOut } = await running(statement, {}, ended);
    const run = refusalOf(execute());
    await isOut();
    expect(await cancel()).toEqual({ cancelled: true });
    expect((await run).message).toBe(
      "The server ended the statement, and what it had changed until then may stay. Look at the data before you run it again.",
    );
  });

  test("of a statement that was quicker leaves its answer", async () => {
    const { server, execute, cancel, isOut } = await running(SELECT, {}, ONE);
    const run = execute();
    await isOut();
    expect(await cancel()).toEqual({ cancelled: false });
    expect((await readAll((await run) as never)).rows).toEqual([[1]]);
    expect(server.running).toEqual([]);
  });

  test("never ends the statement of another mark, nor one of two", async () => {
    const { server, execute, cancel, isOut, finish } = await running(SELECT);
    const other = { mark: "studio-0000000000000000-1", process: 7, id: 7, end: () => {} };
    server.running.push(other);
    const run = execute();
    await isOut(2);
    const mine = server.running.at(-1);
    server.running.push({ ...(mine as typeof other), process: 9 });
    const cancelled = cancel();
    await Bun.sleep(250);
    expect(server.stopped().length).toBeGreaterThan(1);
    expect(server.stopped().filter((sql) => sql.startsWith("CANCEL"))).toEqual([]);
    finish(ONE);
    await run;
    expect(await cancelled).toEqual({ cancelled: false });
    expect(server.running).toContain(other);
  });

  test("looks again where the statement is not found yet, and where a look fails", async () => {
    const { server, execute, cancel, isOut } = await running(SELECT);
    const run = refusalOf(execute());
    await isOut();
    const [entry] = server.running.splice(0);
    const cancelled = cancel();
    await until(() => server.stopped().length >= 2);
    if (entry !== undefined) server.running.push(entry);
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
  });

  test("before anything was sent sends nothing", async () => {
    const { server } = await running(SELECT);
    // The package itself: Studio's side of the call refuses such a call before it.
    const impl = irisProviderImpl();
    const { handle } = await impl.open(openContext(server.port));
    const sent = server.requests.length;
    const request = { statement: SELECT, page: { offset: 0, limit: 10 } } as ExecuteRequest;
    const call = impl.console.execute(handle, request, callContext({ signal: AbortSignal.abort() }));
    expect((await refusalOf(call)).message).toBe("The statement was cancelled before it was sent. Nothing was run.");
    expect(server.requests).toHaveLength(sent);
    await impl.close(handle, callContext());
  });

  test("of a call whose time is over is told as the end of its time", async () => {
    const { server } = await running(SELECT);
    const impl = irisProviderImpl();
    const { handle } = await impl.open(openContext(server.port));
    const request = { statement: SELECT, page: { offset: 0, limit: 10 } } as ExecuteRequest;
    const over = callContext({ signal: AbortSignal.abort(), deadlineMs: -1 });
    expect(await refusalOf(impl.console.execute(handle, request, over))).toMatchObject({
      kind: "timeout",
      message: "The statement's time ended before it was sent. Nothing was run.",
    });
    expect(server.executed()).toEqual([]);
    await impl.close(handle, callContext());
  });

  test("behind the first answer of a read sends no second one", async () => {
    const at: { stop?: () => unknown } = {};
    const connection = await connected({
      [SELECT]: () => {
        at.stop?.();
        return { columns: ["a INTEGER"], rows: [["0"]] };
      },
    });
    closing.push(connection.close);
    const { record, handle, server } = connection;
    at.stop = () => record.console?.cancel?.(handle, { runId: "run" }, callContext());
    const request = { statement: SELECT, page: { offset: 0, limit: 10 }, runId: "run" } as ExecuteRequest;
    expect((await refusalOf(record.console?.execute?.(handle, request, callContext()))).message).toBe(
      "The statement was cancelled before its answer was complete.",
    );
    expect(server.executed()).toEqual([SELECT]);
  });

  test("of a run that waits behind two others sends nothing of it", async () => {
    const { server, record, handle, execute, cancel, isOut, finish } = await running(SELECT);
    const others = [execute({ runId: "a" }), execute({ runId: "b" })];
    await isOut(2);
    const waits = refusalOf(execute());
    await Bun.sleep(5);
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await waits).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent. Nothing was run.",
    });
    finish(ONE);
    finish(ONE);
    await Promise.all(others);
    expect(server.executed()).toEqual([SELECT, SELECT]);
    expect(await record.console?.cancel?.(handle, { runId: "none" }, callContext())).toEqual({ cancelled: false });
  });
});

describe("a statement that waits for a connection", () => {
  test.each([SELECT, "CREATE TABLE u (a INTEGER)"])("is not sent once it is cancelled: %s", async (waiting) => {
    const statement = "CREATE TABLE t (a INTEGER)";
    const { server, record, handle, execute, cancel, isOut, finish } = await running(statement);
    const others = [execute({ runId: "a" }), execute({ runId: "b" })];
    await isOut(2);
    const request = { statement: waiting, page: { offset: 0, limit: 10 }, runId: "run" } as ExecuteRequest;
    const waits = refusalOf(record.console?.execute?.(handle, request, callContext()));
    await Bun.sleep(5);
    expect(await cancel()).toEqual({ cancelled: true });
    // A look that was asked for would be here by then.
    await Bun.sleep(50);
    expect((await waits).message).toBe("The statement was cancelled before it was sent. Nothing was run.");
    finish(DONE);
    finish(DONE);
    await Promise.all(others);
    expect(server.executed()).toEqual([statement, statement]);
    expect(server.stopped()).toEqual([]);
  });
});

test("a cancel of the second read is told as one", async () => {
  const its: { server?: FakeServer } = {};
  const { handler } = runsUntilStopped(() => its.server as FakeServer);
  const connection = await connected({
    [SELECT]: (request, response) =>
      request.sent?.startsWith("WITH") && typeof handler === "function"
        ? handler(request, response)
        : { columns: ["a INTEGER"], rows: [["0"]] },
  });
  closing.push(connection.close);
  const { record, handle, server } = connection;
  its.server = server;
  const request = { statement: SELECT, page: { offset: 0, limit: 10 }, runId: "run" } as ExecuteRequest;
  const run = refusalOf(record.console?.execute?.(handle, request, callContext()));
  await until(() => server.running.length > 0);
  await record.console?.cancel?.(handle, { runId: "run" }, callContext());
  expect(await run).toEqual({ kind: "cancelled", message: "The server ended the statement." });
});

describe("a stop", () => {
  /** A stop over a client that answers each look with one row, behind what `looked` does. */
  const stopWith = (looked: (stop: Stop) => void) => {
    const asked: string[] = [];
    const queryForStop: Client["queryForStop"] = async ({ sql }) => {
      asked.push(sql);
      if (sql.startsWith("CANCEL")) stop.over(true);
      else looked(stop);
      return [{ columns: [], rows: [["7", "1"]] }];
    };
    const stop = createStop({ queryForStop } as Client);
    stop.sending("studio-0000000000000000-1");
    return { asked, stop };
  };

  test("ends nothing where the statement ended while it was looked for", async () => {
    const { asked, stop } = stopWith((over) => over.over(false));
    expect(await stop.stop("cancelled")).toBe(false);
    await Bun.sleep(5);
    expect(asked).toHaveLength(1);
  });

  test("asked for twice is one, for the first reason", async () => {
    const { asked, stop } = stopWith(() => {});
    expect(await Promise.all([stop.stop("timeout"), stop.stop("cancelled")])).toEqual([true, true]);
    expect(stop.reason).toBe("timeout");
    expect(asked).toHaveLength(2);
  });
});

describe("a statement without a mark", () => {
  test("is cut at once, since nothing finds it, and may have been carried out", async () => {
    const statement = "CREATE TABLE t (a INTEGER)";
    const { server, execute, cancel, isOut } = await running(statement);
    const run = refusalOf(execute());
    await isOut();
    const started = performance.now();
    await cancel();
    expect((await run).message).toBe(
      "Studio stopped waiting. The server may still be working on this statement, and it may have been carried out. Look at the data before you run it again.",
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(server.stopped()).toEqual([]);
  });

  test("a plan is one of these, and is a read", async () => {
    let out = false;
    const connection = await connected({ [`EXPLAIN ${SELECT}`]: () => void (out = true) });
    closing.push(connection.close);
    const { record, handle, server } = connection;
    const request = { statement: SELECT, page: { offset: 0, limit: 10 }, plan: true, runId: "run" };
    const run = refusalOf(record.console?.execute?.(handle, request as ExecuteRequest, callContext()));
    await until(() => out);
    await record.console?.cancel?.(handle, { runId: "run" }, callContext());
    expect((await run).message).toBe("Studio stopped waiting. The server may still be working on this statement.");
    expect(server.stopped()).toEqual([]);
  });
});

describe("the end of the time", () => {
  test("is a stop, and is told as one", async () => {
    const { server, execute } = await running(SELECT, { statementTimeoutMs: 60 });
    expect(await refusalOf(execute())).toEqual({
      kind: "timeout",
      message: "The statement took longer than its time. The server ended the statement.",
    });
    expect(server.stopped().at(-1)).toStartWith("CANCEL QUERY");
  });

  test("of the call leaves time for the stop inside it", async () => {
    const { server, execute } = await running(UPDATE);
    const started = performance.now();
    const run = refusalOf(execute({}, callContext({ deadlineMs: 1_200 })));
    await until(() => server.stopped().length > 0);
    // A quarter of the time is kept, which here is from 900 ms on.
    const asked = performance.now() - started;
    expect(asked).toBeGreaterThan(700);
    expect(asked).toBeLessThan(1_100);
    expect(await run).toMatchObject({ kind: "timeout" });
    expect(performance.now() - started).toBeLessThan(1_200);
  });
});

describe("an answer the web server ended the wait for", () => {
  const run = async (statement: string, prepare: (server: FakeServer) => void = () => {}) => {
    const left: string[] = [];
    const connection = await connected({
      [statement]: ({ mark = "" }) => {
        if (mark !== "") left.push(mark);
        prepare(connection.server);
        return page(504);
      },
    });
    closing.push(connection.close);
    const { record, handle, server } = connection;
    const request = { statement, page: { offset: 0, limit: 10 } } as ExecuteRequest;
    const execute = () => refusalOf(record.console?.execute?.(handle, request, callContext()));
    return { server, left, execute };
  };

  test("says that the statement still runs, and its mark is not used again", async () => {
    const { left, execute } = await run(UPDATE, (server) => {
      const mark = server.requests.at(-1)?.mark ?? "";
      server.running.push({ mark, process: 5, id: 5, end: () => {} });
    });
    const { kind, message } = await execute();
    expect(kind).toBe("timeout");
    expect(message).toEndWith(
      "The statement is still running on the server. The statement may have been carried out. Look at the data before you run it again.",
    );
    await execute();
    await execute();
    expect(new Set(left).size).toBe(3);
  });

  test("says that it was not found, which takes three looks", async () => {
    const { server, execute } = await run(SELECT);
    expect((await execute()).message).toEndWith("The statement was not found running on the server any more.");
    expect(server.stopped()).toHaveLength(3);
  });
});

test("a row that names no process ends nothing", async () => {
  const { server, execute, cancel, isOut, finish } = await running(SELECT);
  const run = execute();
  await isOut();
  const [entry] = server.running;
  Object.assign(entry as object, { process: "1 OR 1" });
  const cancelled = cancel();
  await until(() => server.stopped().length >= 2);
  expect(server.stopped().filter((sql) => sql.startsWith("CANCEL"))).toEqual([]);
  finish(ONE);
  await run;
  expect(await cancelled).toEqual({ cancelled: false });
});
