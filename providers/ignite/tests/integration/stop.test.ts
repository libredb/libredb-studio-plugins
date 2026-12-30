/** A stop in every stage of a run: what the server is asked, what the run is told and what the cancel answers. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { hastened } from "../helpers/clock";
import { type FakeAnswer, type FakeIgnite, type FakeOptions, fakeIgnite, NODE } from "../helpers/fake-ignite";
import { callContext, type Opening, openContext, readAll, refusalOf, served } from "../helpers/served";

const provider = served();
const servers: FakeIgnite[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const WRITE = "INSERT INTO T SELECT * FROM S";
const READ = "SELECT * FROM S";
const ID = `${NODE}_17`;
const KILLED: FakeAnswer = { status: 1, message: "57014: The query was cancelled while executing." };
const ENDED =
  "The server ended the statement. Rows it changed stay, and the last of them may be stored a moment later.";
const NOT_CONFIRMED = "The server did not confirm the stop. The statement may still run or have been carried out.";
const STAGE_MS = 20;

/** A server that runs a statement until it is killed, or until the test finishes it. */
interface Listing extends FakeOptions {
  readonly statement?: string;
  readonly opening?: Opening;
  /** What the list holds beside the lookup, by the times it was asked for. */
  readonly listed?: (times: number) => readonly (readonly [string])[];
  /** The answer to a kill; the statement is ended where there is none. */
  readonly kill?: (times: number) => FakeAnswer | undefined;
}

interface Running {
  readonly server: FakeIgnite;
  readonly run: Promise<unknown>;
  readonly cancel: (runId?: string) => Promise<{ readonly cancelled: boolean }>;
  readonly abort: (reason?: unknown) => void;
  readonly finish: (answer: FakeAnswer) => void;
}

async function start(options: FakeOptions): Promise<FakeIgnite> {
  const server = await fakeIgnite(options);
  servers.push(server);
  return server;
}

/** Runs a statement and waits until it is under way. */
async function running({ statement = WRITE, opening, listed, kill, ...options }: Listing = {}): Promise<Running> {
  const { promise: answered, resolve: finish } = Promise.withResolvers<FakeAnswer>();
  let [looked, killed] = [0, 0];
  const server = await start({
    ...options,
    answer(asked) {
      const { sql } = asked;
      if (sql === statement) return answered;
      if (sql.startsWith("SELECT QUERY_ID")) {
        looked += 1;
        return { columns: ["QUERY_ID"], rows: listed?.(looked) ?? [[ID]] };
      }
      if (sql.startsWith("KILL")) {
        killed += 1;
        const own = kill?.(killed);
        if (own !== undefined) return own;
        finish(KILLED);
        return { changed: 0 };
      }
      return options.answer?.(asked);
    },
  });
  const { handle } = await provider.open(openContext(server.port, { ...opening }));
  const controller = new AbortController();
  const run = provider.console!.execute(
    handle,
    { statement, page: { limit: 500, offset: 0 }, runId: "run-1" },
    callContext({ signal: controller.signal }),
  );
  run.catch(() => {});
  await Bun.sleep(STAGE_MS);
  return {
    server,
    run,
    cancel: (runId = "run-1") => provider.console!.cancel!(handle, { runId }, callContext()),
    abort: (reason) => controller.abort(reason),
    finish,
  };
}

const asked = (server: FakeIgnite, word: string): string[] =>
  server.asked.map(({ sql }) => sql).filter((sql) => sql.startsWith(word));
const kills = (server: FakeIgnite): string[] => asked(server, "KILL");
const lookups = (server: FakeIgnite): string[] => asked(server, "SELECT QUERY_ID");

/** Waits until no connection is open, and fails where one stays. */
async function untilClosed(server: FakeIgnite): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  for (let waited = 0; server.open() > 0 && waited < 900; waited += 5) await Bun.sleep(5);
  expect(server.open()).toBe(0);
}

/* oxlint-disable no-await-in-loop -- one server after the other. */
describe("a statement the server works on is ended there, once", () => {
  const ORDERS: Readonly<Record<string, (run: Running) => Promise<unknown>>> = {
    "a cancel": ({ cancel }) => cancel(),
    "an abort": async ({ abort }) => abort(),
    "a cancel, then an abort": ({ cancel, abort }) => {
      const answer = cancel();
      abort();
      return answer;
    },
    "an abort, then a cancel": ({ cancel, abort }) => {
      abort();
      return cancel();
    },
  };

  test.each(Object.keys(ORDERS))("by %s", async (order) => {
    for (const [statement, message] of [
      [WRITE, ENDED],
      [READ, "The statement was cancelled."],
      // A read by its first word may call a function that changes something.
      ["SELECT NOFUNCTION(A) FROM S", ENDED],
    ] as const) {
      const started = await running({ statement });
      const answer = await ORDERS[order]!(started);
      if (answer !== undefined) expect(answer).toEqual({ cancelled: true });
      expect(await refusalOf(started.run)).toEqual({ kind: "cancelled", message });
      expect(kills(started.server)).toEqual([`KILL QUERY '${ID}'`]);
      await untilClosed(started.server);
    }
  });

  test("by its time, and that is told as a timeout", async () => {
    const message =
      "The statement took longer than its time, and the server ended it. Rows it changed stay, and the last of them may be stored a moment later.";
    const own = await running({ opening: { statementTimeoutMs: 80 } });
    expect(await refusalOf(own.run)).toEqual({ kind: "timeout", message });
    const host = await running();
    host.abort(new DOMException("over", "TimeoutError"));
    expect(await refusalOf(host.run)).toEqual({ kind: "timeout", message });
  });

  test("on the connection that waits for it, which finds itself by a word no statement holds and asks for no text", async () => {
    const { server, run, cancel } = await running();
    await cancel();
    await refusalOf(run);
    const [first] = server.asked.filter(({ sql }) => sql === WRITE);
    const stop = server.asked.filter(({ sql }) => /^KILL|^SELECT QUERY_ID/.test(sql));
    expect(stop.map(({ connection }) => connection)).toEqual(stop.map(() => first!.connection));
    expect(stop[0]!.sql).toMatch(
      /^SELECT QUERY_ID FROM SYS\.SQL_QUERIES WHERE SQL NOT LIKE '%([0-9a-f]{32})%' AND INITIATOR_ID IN \(SELECT INITIATOR_ID FROM SYS\.SQL_QUERIES WHERE SQL LIKE '%\1%'\)$/,
    );
  });

  test("once it is on the list, which may take a while", async () => {
    const { server, run, cancel } = await running({ listed: (times) => (times < 4 ? [] : [[ID]]) });
    const began = performance.now();
    expect(await cancel()).toEqual({ cancelled: true });
    expect((await refusalOf(run)).message).toBe(ENDED);
    expect([lookups(server).length, kills(server).length]).toEqual([4, 1]);
    // The server is given a pause between two looks.
    expect(performance.now() - began).toBeGreaterThan(130);
  });

  test("and looked for again where the kill came too late for what it named", async () => {
    const { server, run, cancel } = await running({
      kill: (times) =>
        times === 1 ? { status: 1, message: "50000: Query with provided ID doesn't exist" } : undefined,
    });
    expect(await cancel()).toEqual({ cancelled: true });
    expect((await refusalOf(run)).message).toBe(ENDED);
    expect(kills(server)).toHaveLength(2);
  });

  test("with no timer of the run or of its stop left", async () => {
    const [set, cleared] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "clearTimeout")];
    try {
      const { run, cancel } = await running({ opening: { statementTimeoutMs: 9_000 } });
      await cancel();
      await refusalOf(run);
      await Bun.sleep(60);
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
});

describe("a kill names nothing but this run", () => {
  test.each<readonly [string, readonly (readonly [string])[]]>([
    ["two statements beside the lookup", [[ID], [`${NODE}_19`]]],
    ["an id of another node", [["00000000-0000-0000-0000-000000000001_17"]]],
    ["an id with more behind it", [[`${ID}'; DROP TABLE T --`]]],
    ["an id without a number", [[`${NODE}_`]]],
    ["nothing", []],
  ])("where the list has %s, none is sent and the stop is not said to have worked", async (_, rows) => {
    await hastened(10_000, async () => {
      const { server, run, cancel } = await running({ listed: () => rows });
      expect(await cancel()).toEqual({ cancelled: false });
      expect(await refusalOf(run)).toEqual({ kind: "connection", message: NOT_CONFIRMED });
      expect(kills(server)).toEqual([]);
      await untilClosed(server);
    });
  });

  test("where the run ended between the lookup and the kill, its own answer counts", async () => {
    const started = await running({
      kill: () => {
        started.finish({ changed: 5 });
        return { status: 1, message: "50000: Query with provided ID doesn't exist" };
      },
    });
    expect(await started.cancel()).toEqual({ cancelled: false });
    expect(await readAll((await started.run) as never)).toMatchObject({ rowCount: 5 });
  });
});

describe("a stop is not said to have worked where it did not", () => {
  test("a write that finished first is answered as one", async () => {
    const { server, run, cancel, finish } = await running({ listed: () => [] });
    const answer = cancel();
    await Bun.sleep(10);
    finish({ changed: 5 });
    expect(await answer).toEqual({ cancelled: false });
    expect(await readAll((await run) as never)).toMatchObject({ rowCount: 5 });
    expect(kills(server)).toEqual([]);
  });

  test("the rows of a read that came meanwhile are not shown", async () => {
    const { run, cancel, finish } = await running({ statement: READ, listed: () => [] });
    const answer = cancel();
    finish({ columns: ["N"], rows: [[1]] });
    expect(await answer).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
  });

  test("a statement the server never stops goes on, and is told so", async () => {
    const { run, cancel } = await running({
      statement: "CREATE INDEX I ON T (A)",
      kill: () => ({ status: 1, message: "0A000: Query doesn't support cancellation" }),
    });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(await refusalOf(run)).toEqual({
      kind: "connection",
      message: "The server does not stop this statement, and it goes on.",
    });
  });

  test("a stop the server never answers is given up: the connection's end ends a read and leaves a write open", async () => {
    await hastened(10_000, async () => {
      const write = await running({ kill: () => "silence" });
      expect(await write.cancel()).toEqual({ cancelled: false });
      expect(await refusalOf(write.run)).toEqual({ kind: "connection", message: NOT_CONFIRMED });
      const read = await running({ statement: READ, kill: () => "silence" });
      expect(await read.cancel()).toEqual({ cancelled: true });
      expect(await refusalOf(read.run)).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
    });
  });

  test("nor where the list may not be read or the connection breaks inside of the stop", async () => {
    for (const broken of [{ status: 1_012, message: "no" }, "close"] as const) {
      const server = await start({
        answer: ({ sql }) => (sql === WRITE ? "silence" : sql.startsWith("SELECT QUERY_ID") ? broken : undefined),
      });
      const { handle } = await provider.open(openContext(server.port));
      const run = refusalOf(
        provider.console!.execute(
          handle,
          { statement: WRITE, page: { limit: 1, offset: 0 }, runId: "a" },
          callContext(),
        ),
      );
      await Bun.sleep(STAGE_MS);
      expect(await provider.console!.cancel!(handle, { runId: "a" }, callContext())).toEqual({ cancelled: false });
      expect(await run).toEqual({ kind: "connection", message: NOT_CONFIRMED });
      expect(kills(server)).toEqual([]);
    }
  });

  test("a run of another name, and one that is over, are not stopped", async () => {
    const { run, cancel, finish } = await running();
    finish({ changed: 1 });
    await run;
    expect(await cancel("another")).toEqual({ cancelled: false });
    expect(await cancel()).toEqual({ cancelled: false });
  });
});

describe("before the server has the statement, a stop sends nothing more", () => {
  const BEFORE = { kind: "cancelled", message: "The statement was cancelled before it was sent." };

  test("in the dial and in the first message", async () => {
    for (const quiet of ["dial", "greeting"]) {
      let hold = false;
      const server = await start({ onConnection: (socket) => void (hold && quiet === "greeting" && socket.pause()) });
      // The lookup is asked for a name and not for an address.
      const { handle } = await provider.open(openContext(server.port, { connection: { host: "localhost" } }));
      hold = true;
      const never = { lookup: () => (() => {}) as never };
      const run = refusalOf(
        provider.console!.execute(
          handle,
          { statement: WRITE, page: { limit: 1, offset: 0 }, runId: "a" },
          callContext(quiet === "dial" ? { egress: never } : {}),
        ),
      );
      await Bun.sleep(STAGE_MS);
      expect(await provider.console!.cancel!(handle, { runId: "a" }, callContext())).toEqual({ cancelled: true });
      expect(await run).toEqual(BEFORE);
      expect(asked(server, WRITE)).toEqual([]);
    }
  });
});

test("a run is stopped early enough for the stop to fit into the call", async () => {
  const server = await start({ answer: ({ sql }) => (sql === WRITE ? "silence" : { columns: ["N"], rows: [] }) });
  const { handle } = await provider.open(openContext(server.port));
  const run = (context: Parameters<typeof callContext>[0]) =>
    refusalOf(
      provider.console!.execute(handle, { statement: WRITE, page: { limit: 1, offset: 0 } }, callContext(context)),
    );
  // A quarter of a short time is left for the stop, and five seconds of a long one.
  const set = spyOn(globalThis, "setTimeout");
  try {
    for (const [deadlineMs, own] of [
      [400, 300],
      [60_000, 55_000],
      [Number.MAX_SAFE_INTEGER / 2, 2_147_483_647],
    ] as const) {
      set.mockClear();
      const over = new AbortController();
      const running = run({ deadlineMs, signal: over.signal });
      const [, first] = set.mock.calls[0]!;
      expect(Math.abs(Number(first) - own)).toBeLessThan(50);
      over.abort();
      await running;
    }
  } finally {
    set.mockRestore();
  }
});

test("between two parts, a stop ends the rows and their connection", async () => {
  const rows = Array.from({ length: 600 }, (_, at) => [at]);
  const server = await start({
    answer: ({ sql }) => (sql === READ ? { columns: ["N"], rows } : undefined),
    onNext: () => "silence",
  });
  const { handle } = await provider.open(openContext(server.port));
  const answer = await provider.console!.execute(
    handle,
    { statement: READ, page: { limit: 500, offset: 0 }, runId: "a" },
    callContext(),
  );
  const reading = refusalOf(readAll(answer));
  await Bun.sleep(STAGE_MS);
  expect(await provider.console!.cancel!(handle, { runId: "a" }, callContext())).toEqual({ cancelled: true });
  expect(await reading).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
  expect(lookups(server)).toEqual([]);
  await untilClosed(server);
});

describe("only a stop of this side starts one", () => {
  test("a connection that breaks is told as unsettled for a write, and nothing is sent behind it", async () => {
    const write = await running();
    write.finish("close");
    expect(await refusalOf(write.run)).toEqual({
      kind: "connection",
      message:
        "The connection broke off before the server answered. The statement may have been carried out, in part or whole. Look at the data before you run it again.",
    });
    expect(await write.cancel()).toEqual({ cancelled: false });
    expect([lookups(write.server), kills(write.server), asked(write.server, WRITE).length]).toEqual([[], [], 1]);
    const read = await running({ statement: READ });
    read.finish("close");
    expect((await refusalOf(read.run)).message).toBe("The connection broke off before the server answered.");
  });

  test("somebody else's kill is told as theirs", async () => {
    const write = await running();
    write.finish(KILLED);
    const message = "Somebody ended the statement on the server.";
    expect(await refusalOf(write.run)).toEqual({
      kind: "cancelled",
      message: `${message} Rows it changed stay, and the last of them may be stored a moment later.`,
    });
    const read = await running({ statement: READ });
    read.finish(KILLED);
    expect(await refusalOf(read.run)).toEqual({ kind: "cancelled", message });
  });
});
/* oxlint-enable no-await-in-loop */
