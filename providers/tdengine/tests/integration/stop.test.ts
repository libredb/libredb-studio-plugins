/** A stop in every stage of a run: what the server is asked, what the run is told and what the cancel answers. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type FakeAnswer, type FakeOptions, type FakeTdengine, fakeTdengine, KILLED } from "../helpers/fake-tdengine";
import { callContext, type Opening, openContext, readAll, refusalOf, served } from "../helpers/served";

const provider = served();
const servers: FakeTdengine[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const STATEMENT = "insert into t select * from s";
const ENDED = "The server ended the statement. Rows an INSERT had stored by then stay.";
const STAGE_MS = 40;

interface Running {
  readonly server: FakeTdengine;
  readonly run: Promise<unknown>;
  readonly cancel: (runId?: string) => Promise<{ readonly cancelled: boolean }>;
  readonly abort: (reason?: unknown) => void;
}

/** Runs the statement against a server that answers it `answer`, and waits until it is under way. */
async function running(
  answer: FakeAnswer | "own",
  more: FakeOptions & { readonly opening?: Opening } = {},
): Promise<Running> {
  const { opening, ...options } = more;
  let quiet = false;
  const server = await fakeTdengine({
    ...options,
    answer: (sql, session) => (sql === STATEMENT && answer !== "own" ? answer : options.answer?.(sql, session)),
    signIn: (args) => (quiet ? options.signIn?.(args) : undefined),
  });
  servers.push(server);
  const { handle } = await provider.open(openContext(server.port, opening));
  quiet = true;
  const controller = new AbortController();
  const run = provider.console!.execute(
    handle,
    { statement: STATEMENT, page: { limit: 500, offset: 0 }, runId: "run-1" },
    callContext({ signal: controller.signal }),
  );
  run.catch(() => {});
  await Bun.sleep(STAGE_MS);
  return {
    server,
    run,
    cancel: (runId = "run-1") => provider.console!.cancel!(handle, { runId }, callContext()),
    abort: (reason) => controller.abort(reason),
  };
}

const kills = (server: FakeTdengine): string[] => server.statements().filter((sql) => sql.startsWith("KILL"));
const lookups = (server: FakeTdengine): string[] =>
  server.statements().filter((sql) => sql.startsWith("SELECT kill_id"));

/** Waits until no session is open, and fails where one stays. */
async function untilClosed(server: FakeTdengine): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  for (let waited = 0; server.open() > 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
  expect(server.open()).toBe(0);
}

describe("a statement the server works on is ended there", () => {
  test("by a cancel, alone or before an abort", async () => {
    for (const both of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { server, run, cancel, abort } = await running("running");
      const answer = cancel();
      if (both) abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await answer).toEqual({ cancelled: true });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: ENDED });
      expect(kills(server)).toHaveLength(1);
      expect(server.running.size).toBe(0);
    }
  });

  test("by an abort, alone or before a cancel, which then says so too", async () => {
    const alone = await running("running");
    alone.abort();
    expect(await refusalOf(alone.run)).toEqual({ kind: "cancelled", message: ENDED });
    const both = await running("running");
    both.abort();
    expect(await both.cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(both.run)).toEqual({ kind: "cancelled", message: ENDED });
    expect([kills(alone.server).length, kills(both.server).length]).toEqual([1, 1]);
  });

  test("by its time, and that is told as a timeout", async () => {
    const message = `The statement took longer than its time, and the server ended it. Rows an INSERT had stored by then stay.`;
    const own = await running("running", { opening: { statementTimeoutMs: 80 } });
    expect(await refusalOf(own.run)).toEqual({ kind: "timeout", message });
    const host = await running("running");
    host.abort(new DOMException("over", "TimeoutError"));
    expect(await refusalOf(host.run)).toEqual({ kind: "timeout", message });
  });

  test("by the number it was sent under, on a session that names no database", async () => {
    const { server, run, cancel } = await running("running", { opening: { connection: { database: "power" } } });
    const [number] = [...server.running.keys()];
    await cancel();
    await refusalOf(run);
    expect(number).toBeGreaterThanOrEqual(2 ** 32);
    expect(Number.isSafeInteger(number)).toBe(true);
    expect(lookups(server)[0]).toEndWith(`WHERE query_id = ${number}`);
    expect(server.sessions.map(({ signIn }) => signIn?.db)).toEqual(["power", "power", undefined]);
  });

  test("once it is on the list, which may take a while", async () => {
    const { server, run, cancel } = await running("running", { hiddenFor: 3 });
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: ENDED });
    expect(lookups(server).length).toBeGreaterThanOrEqual(4);
  });

  test("every session is closed afterwards", async () => {
    const { server, run, cancel } = await running("running");
    await cancel();
    await refusalOf(run);
    await untilClosed(server);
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
});

describe("a cancel is not said to have worked where it did not", () => {
  test("a write that finished first is answered as one", async () => {
    let finish = (): void => {};
    const answered = new Promise<FakeAnswer>((resolve) => {
      finish = () => resolve({ affected: 5 });
    });
    const { server, run, cancel } = await running("own", {
      answer: (sql) => (sql === STATEMENT ? answered : undefined),
      hiddenFor: 1_000,
    });
    const answer = cancel();
    await Bun.sleep(30);
    finish();
    expect(await answer).toEqual({ cancelled: false });
    expect(await readAll((await run) as never)).toMatchObject({ rowCount: 5 });
    expect(kills(server)).toEqual([]);
  });

  test("a user who may not end statements is told where to look", async () => {
    for (const code of [771, 9796]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { run, cancel } = await running("running", { kill: { code, message: "Insufficient privilege" } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await cancel()).toEqual({ cancelled: false });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(run)).toEqual({
        kind: "connection",
        message:
          "This user may not end statements on the server, so the statement may still run there. Look for it under Sessions.",
      });
    }
  });

  const NOT_CONFIRMED =
    "The server did not confirm the cancel, so the statement may still run there. Look for it under Sessions.";

  test("nor where the second session cannot be opened", async () => {
    let signedIn = 0;
    const { server, run, cancel } = await running("running", {
      signIn: () => {
        signedIn += 1;
        return signedIn === 1 ? undefined : { code: 855, message: "Authentication failure" };
      },
    });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(await refusalOf(run)).toEqual({ kind: "connection", message: NOT_CONFIRMED });
    expect(signedIn).toBe(2);
    expect(kills(server)).toEqual([]);
  });

  test("nor where the server never answers the stop", async () => {
    const { server, run, cancel } = await running("silent");
    const started = performance.now();
    expect(await cancel()).toEqual({ cancelled: false });
    expect(performance.now() - started).toBeLessThan(11_000);
    expect(await refusalOf(run)).toEqual({ kind: "connection", message: NOT_CONFIRMED });
    expect(kills(server)).toEqual([]);
  }, 15_000);

  test("an identifier of another form is never sent back", async () => {
    const { server, run, cancel } = await running("running", { killId: "1:2'; DROP DATABASE power; --" });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(await refusalOf(run)).toEqual({ kind: "connection", message: NOT_CONFIRMED });
    expect(kills(server)).toEqual([]);
  }, 15_000);

  test("a statement that ended between the look and the kill is looked for again", async () => {
    let asked = 0;
    const { run, cancel } = await running("running", {
      answer: (sql) => {
        if (!sql.startsWith("KILL") || asked > 0) return undefined;
        asked += 1;
        return { code: 782, message: "Connection does not exist" };
      },
    });
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({ kind: "cancelled", message: ENDED });
  });

  test("a run of another name, and one that is over, are not stopped", async () => {
    const { run, cancel } = await running({ affected: 1 });
    await run;
    expect(await cancel("another")).toEqual({ cancelled: false });
    expect(await cancel()).toEqual({ cancelled: false });
  });
});

describe("only a stop of this side starts one", () => {
  test("a connection that breaks is told as unsettled, and nothing is sent behind it", async () => {
    const { server, run, cancel } = await running("broken");
    expect(await refusalOf(run)).toEqual({
      kind: "connection",
      message:
        "The connection broke off before the server answered. The statement may have been carried out. Look at the data before you run it again.",
    });
    expect(await cancel()).toEqual({ cancelled: false });
    expect(lookups(server)).toEqual([]);
    expect(kills(server)).toEqual([]);
    expect(server.statements().filter((sql) => sql === STATEMENT)).toHaveLength(1);
  });

  test("somebody else's kill is told as theirs", async () => {
    const { server, run } = await running("running");
    const [[number, session] = []] = server.running;
    session!.send({ action: "query", req_id: number, ...KILLED });
    expect(await refusalOf(run)).toEqual({
      kind: "cancelled",
      message: "Somebody ended the statement on the server.",
    });
    expect(kills(server)).toEqual([]);
  });
});

describe("before the statement is sent", () => {
  test("a call that is over, or cancelled during the sign-in, sends nothing", async () => {
    const { server, run, cancel } = await running("running", { signIn: () => "silent" });
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(run)).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent.",
    });
    expect(server.statements()).toEqual([]);
  });

  test("a time that is over there is told as one", async () => {
    const { server, run } = await running("running", {
      signIn: () => "silent",
      opening: { statementTimeoutMs: 80 },
    });
    expect(await refusalOf(run)).toEqual({
      kind: "timeout",
      message: "The time of the statement was over before it was sent.",
    });
    expect(server.statements()).toEqual([]);
  });
});

describe("while rows come", () => {
  const rows = (blocks: Iterable<never>): FakeAnswer => ({ columns: [{ name: "n", type: 4 }], blocks });

  test("the session is closed, nothing is killed, and both sides are told so", async () => {
    const { server, run, cancel } = await running(rows([[[1]], "silent"] as never));
    const answer = (await run) as Awaited<ReturnType<NonNullable<typeof provider.console>["execute"]>>;
    const read = readAll(answer);
    read.catch(() => {});
    await Bun.sleep(20);
    expect(await cancel()).toEqual({ cancelled: true });
    expect(await refusalOf(read)).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled, and its rows are no longer read.",
    });
    await untilClosed(server);
    expect([lookups(server), kills(server)]).toEqual([[], []]);
  });

  test("a first block that does not come is stopped the same way", async () => {
    const { server, run, cancel } = await running(rows(["silent"] as never));
    expect(await cancel()).toEqual({ cancelled: true });
    expect((await refusalOf(run)).kind).toBe("cancelled");
    expect(kills(server)).toEqual([]);
  });
});
