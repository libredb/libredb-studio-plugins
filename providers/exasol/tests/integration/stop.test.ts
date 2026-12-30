/** A stop in every stage of a run: what the server is asked, what the run is told and what the cancel answers. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type AddressInfo, connect, createServer } from "node:net";
import { encodedRowBytes, type ExecuteAnswer, type PageBound, type SocketEgress } from "@libredb/provider-sdk/calls";
import { runStatement } from "../../src/execute";
import { createRuns } from "../../src/runs";
import { StoppableRun } from "../../src/stop";
import type { FakeAnswer, FakeExasol, FakeOptions } from "../helpers/fake-exasol";
import { closeAll, opened, provider, start, until } from "../helpers/opened";
import { callContext, openContext, type Opening, readAll, refusalOf } from "../helpers/served";

afterEach(closeAll);

const WRITE = "insert into t select * from s";
const READ = "select n from t";
const ENDED = "The server ended the statement, and nothing of it stays.";
const UNSENT = "The statement was cancelled before it was sent.";
const N = { name: "N", type: "DECIMAL", precision: 18, scale: 0 };
const upTo = (count: number) => Array.from({ length: count }, (_, at) => [at + 1]);

interface Running {
  readonly server: FakeExasol;
  readonly run: Promise<unknown>;
  readonly cancel: () => Promise<{ readonly cancelled: boolean }>;
  readonly abort: (reason?: unknown) => void;
}

interface Stage extends FakeOptions {
  readonly statement?: string;
  readonly opening?: Opening;
  /** What the run is waited for. */
  readonly reached?: (server: FakeExasol) => boolean;
}

/** Runs a statement against a server that answers it `answer`, and waits until it is under way. */
async function running(answer: FakeAnswer | Promise<FakeAnswer>, stage: Stage = {}): Promise<Running> {
  const { statement = WRITE, opening, reached = (s) => s.statements().includes(statement), ...options } = stage;
  const { server, execute, cancel } = await opened(
    { ...options, answer: (sql) => (sql === statement ? answer : undefined) },
    opening,
  );
  const controller = new AbortController();
  const run = execute(statement, { runId: "run-1", signal: controller.signal });
  run.catch(() => {});
  await until(() => reached(server));
  return { server, run, cancel: () => cancel("run-1"), abort: (reason) => controller.abort(reason) };
}

/** The four ways a stop comes; each answers what the cancels among them answered. */
const ORDERS: readonly (readonly [string, (run: Running) => Promise<readonly boolean[]>])[] = [
  ["a cancel", async ({ cancel }) => [(await cancel()).cancelled]],
  [
    "an abort, then a cancel",
    async ({ cancel, abort }) => {
      abort();
      return [(await cancel()).cancelled];
    },
  ],
  [
    "a cancel, then an abort",
    async ({ cancel, abort }) => {
      const answer = cancel();
      abort();
      return [(await answer).cancelled];
    },
  ],
  [
    "an abort alone",
    async ({ abort }) => {
      abort();
      return [];
    },
  ],
];

describe.each(ORDERS)("%s", (_, stop) => {
  test("ends a statement on the server once, and closes its session", async () => {
    const running1 = await running("running");
    const stopped = await stop(running1);
    expect(await refusalOf(running1.run)).toEqual({ kind: "cancelled", message: ENDED });
    expect(stopped.every(Boolean)).toBe(true);
    expect(running1.server.aborts()).toBe(1);
    await until(() => running1.server.open() === 0);
  });

  test("before the statement is sent sends neither it nor a request to end it", async () => {
    let isOpen = false;
    const held = await running("running", {
      preprocessor: () => (isOpen ? "silent" : undefined),
      opening: { policy: { refuseWrites: true } },
      statement: READ,
      reached: (server) => {
        isOpen = true;
        return server.sessions.at(-1)!.commands.length > 0;
      },
    }).catch(() => undefined);
    // The open itself asks the same, so the switch is thrown behind it.
    if (held === undefined) throw new Error("the run did not start");
    const stopped = await stop(held);
    expect(await refusalOf(held.run)).toEqual({ kind: "cancelled", message: UNSENT });
    expect(stopped.every(Boolean)).toBe(true);
    expect([held.server.statements(), held.server.aborts()]).toEqual([[], 0]);
    await until(() => held.server.open() === 0);
  });

  test("behind the end of a write finds nothing to stop", async () => {
    let finish: (answer: FakeAnswer) => void = () => {};
    const answer = new Promise<FakeAnswer>((resolve) => {
      finish = resolve;
    });
    const late = await running(answer);
    const stopping = stop(late);
    await until(() => late.server.aborts() === 1);
    finish({ changed: 5 });
    expect((await stopping).some(Boolean)).toBe(false);
    expect(await readAll((await late.run) as never)).toEqual({ rows: [], rowCount: 5, warnings: [] });
    expect(late.server.aborts()).toBe(1);
  });

  test("while rows are read closes the session, and asks the server nothing", async () => {
    const reading = await running({ columns: [N], rows: upTo(1_500), inline: 400 }, { statement: READ });
    const [result] = ((await reading.run) as ExecuteAnswer).results;
    const limit = { maxRows: 400, maxBytes: 1_048_576, measure: encodedRowBytes };
    expect((await result!.next(limit)).rows).toHaveLength(400);
    const stopped = await stop(reading);
    expect(stopped.every(Boolean)).toBe(true);
    expect(await refusalOf(result!.next(limit))).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled, and its rows are no longer read.",
    });
    expect(reading.server.aborts()).toBe(0);
    await until(() => reading.server.open() === 0);
  });
});

test("a stop that comes with the first rows ends the read, and says so", async () => {
  const { run, cancel, server } = await running("running", {
    statement: READ,
    ended: { columns: [N], rows: [[1]] },
  });
  expect(await cancel()).toEqual({ cancelled: true });
  expect(await refusalOf(run)).toEqual({
    kind: "cancelled",
    message: "The statement was cancelled, and its rows are no longer read.",
  });
  await until(() => server.open() === 0);
});

test.each([
  ["while its rows are read", { columns: [N], rows: upTo(1_500), inline: 400 }, undefined],
  ["with its first rows", "running", { columns: [N], rows: [[1]] }],
] as const)("a script stopped %s is told as carried out", async (_, answer, ended) => {
  const { run, cancel } = await running(answer as FakeAnswer, {
    statement: "execute script s()",
    ...(ended === undefined ? {} : { ended: ended as FakeAnswer }),
  });
  const message = "The script was carried out, and its rows are no longer read.";
  if (ended !== undefined) {
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message });
    return;
  }
  const [result] = ((await run) as ExecuteAnswer).results;
  const limit = { maxRows: 400, maxBytes: 1_048_576, measure: encodedRowBytes };
  expect((await result!.next(limit)).rows).toHaveLength(400);
  expect(await cancel()).toEqual({ cancelled: true });
  expect(await refusalOf(result!.next(limit))).toEqual({ kind: "cancelled", message });
});

test("a script whose rows come as its time is over is told as carried out, and that the time was over", async () => {
  const { run } = await running("running", {
    statement: "execute script s()",
    opening: { statementTimeoutMs: 80 },
    ended: { columns: [N], rows: [[1]] },
  });
  expect(await refusalOf(run)).toEqual({
    kind: "timeout",
    message: "The time of the statement was over. The script was carried out, and its rows are no longer read.",
  });
});

test("rows that have come are no longer handed on once the read is stopped", async () => {
  const { run, cancel } = await running({ columns: [N], rows: upTo(900) }, { statement: READ });
  const [result] = ((await run) as ExecuteAnswer).results;
  const limit = { maxRows: 400, maxBytes: 1_048_576, measure: encodedRowBytes };
  expect((await result!.next(limit)).rows).toHaveLength(400);
  expect(await cancel()).toEqual({ cancelled: true });
  expect(await refusalOf(result!.next(limit))).toEqual({
    kind: "cancelled",
    message: "The statement was cancelled, and its rows are no longer read.",
  });
});

test("the reason of the first stop decides whether it was the time or somebody", async () => {
  const message = `The time of the statement was over. ${ENDED}`;
  const own = await running("running", { opening: { statementTimeoutMs: 80 } });
  expect(await refusalOf(own.run)).toEqual({ kind: "timeout", message });
  const host = await running("running");
  host.abort(new DOMException("over", "TimeoutError"));
  const cancelled = host.cancel();
  expect(await refusalOf(host.run)).toEqual({ kind: "timeout", message });
  expect(await cancelled).toEqual({ cancelled: true });
  expect([own.server.aborts(), host.server.aborts()]).toEqual([1, 1]);
});

test.each([
  ["execute script s()", "The server ended the script. What it had committed by then stays."],
  [
    "reorganize schema s",
    "The server ended the statement. The tables it was through with stay as it left them, and no value was changed.",
  ],
  ["export t into local csv file 'a'", "The server ended the export. A part of the file may be there."],
  ["import into t from local csv file 'a'", "The server ended the import, and nothing of it stays in the database."],
  [
    "insert into t select * from (import from local csv file 'a')",
    "The server ended the import, and nothing of it stays in the database.",
  ],
])("what stays of an ended statement is told by its sort: %s", async (statement, message) => {
  const { run, cancel } = await running("running", { statement });
  expect(await cancel()).toEqual({ cancelled: true });
  expect(await refusalOf(run)).toEqual({ kind: "cancelled", message });
});

test("a script is told as ended where the server ended the statement in it", async () => {
  const statement = "execute script s()";
  const ended = { code: "43000", text: '"Client requested execution abort." caught in script "S"."S" at line 1' };
  const message = "The server ended the script. What it had committed by then stays.";
  const stopped = await running("running", { statement, ended });
  expect(await stopped.cancel()).toEqual({ cancelled: true });
  expect(await refusalOf(stopped.run)).toEqual({ kind: "cancelled", message });
  const late = await running("running", { statement, ended, opening: { statementTimeoutMs: 80 } });
  const timeout = { kind: "timeout", message: `The time of the statement was over. ${message}` };
  expect(await refusalOf(late.run)).toEqual(timeout);
});

test("a statement that fails with the words of a stop as it is stopped has failed", async () => {
  const text = '"Client requested execution abort." caught in script "S"."S" at line 1';
  const { run, cancel } = await running("running", { ended: { code: "22002", text } });
  expect(await cancel()).toEqual({ cancelled: false });
  expect((await refusalOf(run)).kind).toBe("query");
});

test("a script that fails with the words of a stop nobody asked for has failed", async () => {
  const text = '"Client requested execution abort." caught in script "S"."S" at line 1';
  const { run } = await running({ code: "43000", text }, { statement: "execute script s()" });
  expect(await refusalOf(run)).toEqual({
    kind: "query",
    message: `The server refused the statement. The server said: ${text} (code 43000) What the script had committed before stays.`,
  });
});

test("a statement another session ended is told as cancelled, and by whom", async () => {
  const { run } = await running({ code: "R0003", text: "Client requested execution abort." });
  expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: `${ENDED} Another session asked for it.` });
});

test("a stop beside a failure of the statement answers that failure, and no", async () => {
  const { run, cancel } = await running("running", { ended: { code: "22012", text: "division by zero" } });
  expect(await cancel()).toEqual({ cancelled: false });
  expect((await refusalOf(run)).message).toBe("A value does not fit. The server said: division by zero (code 22012)");
});

test.each([
  [WRITE, "The statement was carried out whole or not at all: look before you run it again."],
  ["execute script s()", "The script may have been carried out in whole or in part: look before you run it again."],
  ["recompress tables a, b", "The statement may have been carried out in whole or in part. It changes no value."],
  ["export t into local csv file 'a'", "A part of the file may be there: look before you run it again."],
])("a connection that breaks inside of the stop leaves open what was done: %s", async (statement, sentence) => {
  const { run, cancel } = await running("running", { statement, ended: "broken" });
  expect(await cancel()).toEqual({ cancelled: false });
  expect(await refusalOf(run)).toEqual({
    kind: "connection",
    message: `The connection ended before the server's answer. ${sentence}`,
  });
});

test("a read-only connection that breaks inside of the stop left nothing to look at", async () => {
  const opening = { policy: { refuseWrites: true } };
  const { run, cancel } = await running("running", { statement: READ, ended: "broken", opening });
  expect(await cancel()).toEqual({ cancelled: false });
  expect((await refusalOf(run)).message).toBe("The connection ended before the server's answer.");
});

test("a run that is over is not stopped", async () => {
  const run = new StoppableRun({ sort: "statement", writes: true });
  run.end();
  expect(await run.stop("cancelled")).toBe(false);
  expect(run.opening.aborted).toBe(false);
});

test("a server that does not answer a stop is given up after ten seconds, with no timer left", async () => {
  const real = globalThis.setTimeout;
  const waits: number[] = [];
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms: number) => {
    waits.push(ms);
    return real(work, ms === 10_000 ? 20 : ms);
  }) as never);
  const cleared = spyOn(globalThis, "clearTimeout");
  try {
    const { run, cancel, server } = await running("running", { ended: "silent" });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(await refusalOf(run)).toEqual({
      kind: "connection",
      message:
        "The server did not confirm the cancel. The statement was carried out whole or not at all: look before you run it again.",
    });
    expect(waits.filter((ms) => ms === 10_000)).toHaveLength(1);
    await until(() => server.open() === 0);

    const next = await running("running", { opening: { statementTimeoutMs: 9_000 } });
    await next.cancel();
    await refusalOf(next.run);
    let finish: (answer: FakeAnswer) => void = () => {};
    const late = await running(new Promise<FakeAnswer>((resolve) => (finish = resolve)));
    const stopping = late.cancel();
    await until(() => late.server.aborts() === 1);
    finish({ changed: 1 });
    expect(await stopping).toEqual({ cancelled: false });
    await late.run;
    const gone = new Set<unknown>(cleared.mock.calls.map(([timer]) => timer));
    const left = set.mock.calls.flatMap(([, ms], at) =>
      ms === 9_000 || (ms === 10_000 && at > waits.indexOf(10_000)) ? [gone.has(set.mock.results[at]!.value)] : [],
    );
    expect(left.length).toBeGreaterThanOrEqual(3);
    expect(left).not.toContain(false);
  } finally {
    set.mockRestore();
    cleared.mockRestore();
  }
});

test("a stop that comes while a large statement still leaves the socket goes behind it", async () => {
  const statement = `insert into t values ('${"x".repeat(1_000_000)}')`;
  const { server, execute, cancel } = await opened({ answer: () => "running" });
  const run = execute(statement, { runId: "large" });
  await until(() => server.sessions.length === 2 && server.sessions[1]!.commands.includes("getAttributes"));
  await Bun.sleep(0);
  const stopped = cancel("large");
  const told = await refusalOf(run);
  await stopped;
  // The stop came before the first byte or behind the last one, and never in the middle.
  expect([UNSENT, ENDED]).toContain(told.message);
  expect(server.aborts()).toBe(told.message === ENDED ? 1 : 0);
});

test("a run is no longer known once it is over, and one that never was is not cancelled", async () => {
  const { execute, cancel } = await opened({ answer: () => ({ columns: [N], rows: upTo(3) }) });
  await readAll(await execute(READ, { runId: "run-1" }));
  expect(await cancel("run-1")).toEqual({ cancelled: false });
  expect(await cancel("never")).toEqual({ cancelled: false });
});

test("a call that is over before it starts opens no session", async () => {
  let isOpened = false;
  const run = runStatement({
    open: async () => {
      isOpened = true;
      throw new Error("a session was opened");
    },
    runs: createRuns(),
    readOnly: false,
    release: "2026.2.0",
    statementTimeoutMs: undefined,
    request: { statement: WRITE, page: { limit: 1, offset: 0 } },
    ctx: { deadline: Date.now() + 5_000, signal: AbortSignal.abort() },
  });
  expect(await run.catch((error: unknown) => error)).toMatchObject({ kind: "cancelled", message: UNSENT });
  expect(isOpened).toBe(false);
});

/** Runs a write on a session that answers at once, and gives what it was asked and which waits were set. */
async function onSession(page: PageBound, deadline = Date.now() + 5_000) {
  const asked: number[] = [];
  const session = {
    execute: async (_: string, most: number) => (asked.push(most), { changed: 1 }),
    end() {},
  };
  const set = spyOn(globalThis, "setTimeout");
  try {
    await runStatement({
      open: async () => session as never,
      runs: createRuns(),
      readOnly: false,
      release: "2026.2.0",
      statementTimeoutMs: undefined,
      request: { statement: WRITE, page },
      ctx: { deadline, signal: new AbortController().signal },
    });
    return { asked, waits: set.mock.calls.map(([, ms]) => ms ?? 0) };
  } finally {
    set.mockRestore();
  }
}

test("a page without an end asks the server for all rows", async () => {
  expect((await onSession({ unlimited: true })).asked).toEqual([0]);
  expect((await onSession({ limit: 10, offset: 5 })).asked).toEqual([15]);
});

test("a statement is stopped before the call's own deadline, with time left to tell what became of it", async () => {
  const [long = Infinity] = (await onSession({ limit: 1, offset: 0 }, Date.now() + 100_000)).waits;
  expect(long).toBeLessThanOrEqual(95_000);
  expect(long).toBeGreaterThan(90_000);
  const [short = Infinity] = (await onSession({ limit: 1, offset: 0 }, Date.now() + 1_000)).waits;
  expect(short).toBeLessThanOrEqual(750);
});

test("a statement may take longer than a step of the opening of its session", async () => {
  const real = globalThis.setTimeout;
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms: number) =>
    real(work, ms === 8_000 ? 400 : ms)) as never);
  try {
    const answer = async (): Promise<FakeAnswer> => (await new Promise((done) => real(done, 600)), { changed: 1 });
    const { execute } = await opened({ answer });
    expect(await readAll(await execute(WRITE))).toMatchObject({ rowCount: 1 });
  } finally {
    set.mockRestore();
  }
});

/** Passes connections on to `port` until it is told to hold them, so that a TLS handshake gets no answer. */
async function relayTo(port: number) {
  const held = { isHeld: false, count: 0 };
  const server = createServer((near) => {
    near.on("error", () => {});
    if (held.isHeld) return void (held.count += 1);
    const far = connect(port, "127.0.0.1");
    far.on("error", () => near.destroy());
    near.pipe(far).pipe(near);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { held, port: (server.address() as AddressInfo).port, close: () => server.close() };
}

const OPENING = ["lookup", "TLS handshake", "upgrade", "login", "sign-in"] as const;

describe.each(OPENING)("a stop during the %s of a run's session", (stage) => {
  test.each(ORDERS)("by %s sends no statement and leaves no socket", async (_, stop) => {
    let isHeld = false;
    let lookups = 0;
    const silentAt = (one: string) => (isHeld && stage === one ? ("silent" as const) : undefined);
    const server = await start({
      get upgrade() {
        return silentAt("upgrade");
      },
      get login() {
        return silentAt("login");
      },
      get signIn() {
        return silentAt("sign-in");
      },
    });
    const relay = await relayTo(server.port);
    const egress: SocketEgress = {
      lookup: () => (_host, _options, callback) => {
        lookups += 1;
        if (silentAt("lookup") === undefined) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      },
    };
    const { handle } = await provider.open(openContext(relay.port, { connection: { host: "localhost" }, egress }));
    await until(() => server.open() === 0);
    const before = server.sessions.length;
    isHeld = true;
    relay.held.isHeld = stage === "TLS handshake";
    const controller = new AbortController();
    const run = provider.console!.execute(
      handle,
      { statement: WRITE, page: { limit: 1, offset: 0 }, runId: "run-1" },
      callContext({ signal: controller.signal, egress }),
    );
    run.catch(() => {});
    await until(() => {
      const commands = server.sessions[before]?.commands ?? [];
      if (stage === "lookup") return lookups === 2;
      if (stage === "TLS handshake") return relay.held.count === 1;
      return stage === "upgrade" ? server.open() === 1 : commands.includes(stage);
    });
    const stopped = await stop({
      server,
      run,
      cancel: () => provider.console!.cancel!(handle, { runId: "run-1" }, callContext()),
      abort: () => controller.abort(),
    });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: UNSENT });
    expect(stopped.every(Boolean)).toBe(true);
    await until(() => server.open() === 0);
    expect([server.statements(), server.aborts()]).toEqual([[], 0]);
    relay.close();
  });
});
