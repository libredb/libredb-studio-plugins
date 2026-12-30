/**
 * How a statement ends before its time, against a double that does what the server was measured to do: a search ends
 * where KILL names its connection while it runs, and answers a part of its rows with status 200; a write ends by
 * nothing; both go on where their connection is closed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { RunSession } from "../../src/execute";
import { createStop } from "../../src/stop";
import { SIGN_IN } from "../helpers/credentials";
import {
  type Answer,
  CONNECTION_ID,
  DENIED,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  meta,
  set,
  sets,
  table,
  written,
} from "../helpers/fake-server";
import { relay } from "../helpers/relay";
import { refusal, run, type RunOptions, sessionOf } from "../helpers/runs";

const READ = "SELECT id FROM t LIMIT 0,51;SHOW META";
const WRITE = "REPLACE INTO t SELECT id FROM b";
const PART = sets(set(["id:long"], [[1]]), meta(1));
const MISSED = "The server may go on with it until it ends.";
const OPEN =
  "The statement may have been carried out, and the server may still be at it. Look at the data before you run it again.";

const closes: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- what stands on another is closed first.
    await close();
  }
});

interface Double {
  readonly server: FakeServer;
  readonly session: RunSession;
  /** The statements that run now, each by its connection. */
  readonly running: Map<number, () => void>;
  kills(): number;
}

/** @param options How long a KILL takes to end a search, how long a write takes, and how far the server is. */
async function double({
  endsAfter = 5,
  writes = 60,
  ms = 0,
  answers = {} as Record<string, Handler>,
} = {}): Promise<Double> {
  const running = new Map<number, () => void>();
  const say = (response: ServerResponse, { body = "" }: Answer): void => {
    if (!response.destroyed) response.end(body);
  };
  const server = await fakeServer({
    [READ]: ({ connection }, response) => {
      running.set(connection, () => {
        running.delete(connection);
        say(response, PART);
      });
      return undefined;
    },
    [WRITE]: ({ connection }, response) => {
      running.set(connection, () => undefined);
      setTimeout(() => {
        running.delete(connection);
        say(response, written(5));
      }, writes);
      return undefined;
    },
    KILL: ({ sql }) => {
      const end = running.get(Number(sql.slice(5)));
      if (end !== undefined) setTimeout(end, endsAfter);
      return written();
    },
    ...answers,
  });
  const far = await relay(server.port, ms);
  const session = sessionOf(far.port);
  closes.push(
    () => session.client.close(),
    () => far.close(),
    () => server.close(),
  );
  return { server, session, running, kills: () => server.sent().filter((sql) => sql.startsWith("KILL")).length };
}

const deadline = (ms = 10_000) => Date.now() + ms;

/** Starts `statement` as run `r`; `sent` waits until the server has it. */
function start({ session, server }: Double, statement: string, options: RunOptions = {}) {
  const controller = new AbortController();
  const ran = run(session, statement, { runId: "r", signal: controller.signal, ...options }).then(
    (answer) => ({ answer, error: undefined }),
    (error: Error & { kind?: string }) => ({ answer: undefined, error }),
  );
  const sent = async (count = 1): Promise<void> => {
    // oxlint-disable-next-line no-await-in-loop -- looked at again only after a wait.
    while (server.sent().filter((sql) => !sql.startsWith("KILL")).length < count) await pause(2);
  };
  return { controller, ran, sent, cancel: () => session.runs.cancel("r", deadline()) };
}

type Started = ReturnType<typeof start>;
const ORDERS: Readonly<Record<string, (run: Started) => Promise<boolean> | undefined>> = {
  "cancel alone": ({ cancel }) => cancel(),
  "abort, then cancel": ({ controller, cancel }) => {
    controller.abort();
    return cancel();
  },
  "cancel, then abort": ({ controller, cancel }) => {
    const told = cancel();
    controller.abort();
    return told;
  },
  "abort alone": ({ controller }) => {
    controller.abort();
    return undefined;
  },
};

describe.each(Object.entries(ORDERS))("with 20 ms each way, %s", (_name, stop) => {
  test("ends a search on the server, and shows none of its rows", async () => {
    const it = await double({ ms: 20 });
    const started = start(it, "SELECT id FROM t");
    await started.sent();
    const told = stop(started);
    const { error } = await started.ran;
    expect([error?.kind, error?.message]).toEqual(["cancelled", "The statement was cancelled."]);
    expect(await told).not.toBe(false);
    expect([it.running.size, it.kills()]).toEqual([0, 1]);
  });

  test("lets a write come to its end, and tells what it did", async () => {
    const it = await double({ ms: 20 });
    const started = start(it, WRITE);
    await started.sent();
    const told = stop(started);
    const { answer } = await started.ran;
    expect(answer).toMatchObject({
      counts: [5],
      warnings: ["The statement was carried out before the stop reached it."],
    });
    expect(await told).not.toBe(true);
    expect(it.kills()).toBe(0);
  });

  test.each([READ, WRITE])("sends nothing where it comes before the statement: %s", async (statement) => {
    const it = await double({ ms: 20 });
    const started = start(it, statement === READ ? "SELECT id FROM t" : WRITE);
    const told = stop(started);
    const { error } = await started.ran;
    expect([error?.kind, error?.message]).toEqual([
      "cancelled",
      "The statement was cancelled before it was sent. Nothing was run.",
    ]);
    expect(await told).not.toBe(false);
    await pause(60);
    expect(it.server.sent()).toEqual([]);
  });
});

test("at every moment of a run a stop ends it, and the server is left with nothing", async () => {
  const it = await double({ ms: 5 });
  for (let wait = 0; wait < 60; wait += 3) {
    const started = start(it, "SELECT id FROM t");
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    await pause(wait);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
    expect([told, error?.kind]).toEqual([true, "cancelled"]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(12);
    expect(it.running.size).toBe(0);
  }
});

describe("a search", () => {
  test("whose KILL overtakes it is asked to end again", async () => {
    let held = 0;
    const it = await double();
    const slow = it.server.answers.get(READ) as (
      ...of: Parameters<Extract<Handler, (...args: never) => unknown>>
    ) => undefined;
    it.server.answers.set(READ, (request, response) => {
      held += 1;
      setTimeout(() => slow(request, response), 150);
      return undefined;
    });
    const started = start(it, "SELECT id FROM t");
    await started.sent();
    expect(await started.cancel()).toBe(true);
    expect((await started.ran).error?.message).toBe("The statement was cancelled.");
    expect([held, it.kills()]).toEqual([1, 3]);
  });

  test("whose connection has no number, or whose user may not end it, is cut and told as such", async () => {
    for (const answers of [{ [CONNECTION_ID]: DENIED }, { KILL: DENIED }] as Record<string, Handler>[]) {
      // oxlint-disable no-await-in-loop -- one server after the other.
      const it = await double({ answers });
      const started = start(it, "SELECT id FROM t");
      await started.sent();
      const told = started.cancel();
      const { error } = await started.ran;
      expect([error?.kind, error?.message, await told]).toEqual([
        "cancelled",
        `The statement was cancelled. ${MISSED}`,
        false,
      ]);
      expect(it.kills()).toBe("KILL" in answers ? 1 : 0);
      // oxlint-enable no-await-in-loop
    }
  });

  test("that does not end is cut at the end of the call, and never told as ended, whatever KILL answers", async () => {
    const unknown = errorAnswer("Unknown connection id: 1");
    for (const [first, then] of [
      [written(), written()],
      [unknown, unknown],
      [written(), unknown],
      [errorAnswer("busy"), written()],
    ] as const) {
      // oxlint-disable no-await-in-loop -- one server after the other.
      const it = await double({
        answers: {
          KILL: () => {
            it.server.answers.set("KILL", then);
            return first;
          },
        },
      });
      const started = start(it, "SELECT id FROM t", { deadlineMs: 600 });
      await started.sent();
      const [told, { error }] = await Promise.all([it.session.runs.cancel("r", deadline()), started.ran]);
      expect([told, error?.message, it.running.size]).toEqual([false, `The statement was cancelled. ${MISSED}`, 1]);
      expect(it.kills()).toBeGreaterThanOrEqual(3);
      // oxlint-enable no-await-in-loop
    }
  });

  test("whose connection breaks while it is ended is asked for once more", async () => {
    const it = await double({
      answers: {
        KILL: () => {
          it.server.answers.set("KILL", written());
          for (const each of broken) each.destroy();
          return written();
        },
      },
    });
    const broken: ServerResponse[] = [];
    it.server.answers.set(READ, (_, response) => void broken.push(response));
    const started = start(it, "SELECT id FROM t");
    await started.sent();
    const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
    expect([told, error?.message, it.kills()]).toEqual([false, `The statement was cancelled. ${MISSED}`, 2]);
  });
});

test("a write that is not over at the end of the call is told as open, and never as ended", async () => {
  const it = await double({ writes: 900 });
  const started = start(it, WRITE, { deadlineMs: 400 });
  await started.sent();
  const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
  expect([told, error?.kind, error?.message]).toEqual([false, "connection", OPEN]);
  expect([it.kills(), it.server.sent()]).toEqual([0, [WRITE]]);
});

test("a write the server refuses after the stop is told in the server's words", async () => {
  const it = await double();
  it.server.answers.set(WRITE, (_, response) => {
    setTimeout(() => response.writeHead(500).end('{"error":"no such table \'b\'"}'), 40);
    return undefined;
  });
  const started = start(it, WRITE);
  await started.sent();
  const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
  expect([told, error?.kind, error?.message]).toEqual([false, "query", "no such table 'b'."]);
});

test("the end of a statement's time stops it in the same way, with words of its own", async () => {
  const it = await double();
  const session = { ...it.session, statementTimeoutMs: 40 };
  const read = await refusal(run(session, "SELECT id FROM t"));
  expect([read.kind, read.message]).toEqual(["timeout", "The statement took longer than its time, so it was ended."]);
  expect((await run(session, WRITE)).warnings).toEqual(["The statement was carried out before the stop reached it."]);
  // The end of the call itself.
  const call = await refusal(run(it.session, "SELECT id FROM t", { deadlineMs: 120 }));
  await pause(20);
  expect([call.kind, it.running.size]).toEqual(["timeout", 0]);
});

test("a search out of time whose answer did not come is not told as ended", async () => {
  const it = await double({ answers: { KILL: written() } });
  const { kind, message, facts } = await refusal(run(it.session, "SELECT id FROM t", { deadlineMs: 400 }));
  expect([kind, message, facts.unsettled]).toEqual([
    "timeout",
    `The statement took longer than its time, so its answer is no longer waited for. ${MISSED}`,
    true,
  ]);
});

test("a write is told by its own answer alone, whatever a KILL, a closed connection or the time says", async () => {
  const lost = "The statement may have been carried out";
  const it = await double({ answers: { KILL: written() } });
  it.server.answers.set(WRITE, (_, response) => void setTimeout(() => response.destroy(), 40));
  const started = start(it, WRITE);
  await started.sent();
  const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
  expect([told, error?.kind, error?.message]).toEqual([false, "connection", OPEN]);
  expect((await refusal(run(it.session, WRITE))).message).toContain(lost);
  it.server.answers.set(WRITE, () => undefined);
  const late = await refusal(run({ ...it.session, statementTimeoutMs: 40 }, WRITE, { deadlineMs: 500 }));
  expect([late.kind, late.message, it.kills()]).toEqual(["connection", OPEN, 0]);
});

test("a run that failed by itself is ended by no KILL, and a later cancel finds none", async () => {
  const it = await double({ answers: { [READ]: errorAnswer("no such table 't'") } });
  const started = start(it, "SELECT id FROM t");
  expect((await started.ran).error?.message).toBe("no such table 't'.");
  expect(await started.cancel()).toBe(false);
  started.controller.abort();
  await pause(20);
  expect(it.kills()).toBe(0);
});

test("nothing is left of a run: no name, no listener and no timer", async () => {
  const it = await double({ writes: 5 });
  const controller = new AbortController();
  const listeners = { added: 0, removed: 0 };
  const { signal } = controller;
  const [add, remove] = [signal.addEventListener.bind(signal), signal.removeEventListener.bind(signal)];
  signal.addEventListener = (...of: Parameters<typeof add>) => {
    listeners.added += 1;
    add(...of);
  };
  signal.removeEventListener = (...of: Parameters<typeof remove>) => {
    listeners.removed += 1;
    remove(...of);
  };
  for (let each = 0; each < 3; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one run after the other, each of the same name.
    await run(it.session, WRITE, { runId: "r", signal });
  }
  expect(listeners).toEqual({ added: 3, removed: 3 });
  expect(await it.session.runs.cancel("r", deadline())).toBe(false);
});

test("a statement that waits for a connection of its own is never sent once it is stopped", async () => {
  const server = await fakeServer({
    // The server ends its connection behind the number, so the statement needs another one.
    [CONNECTION_ID]: { ...table(["connection_id():long"], [[7]]), headers: { connection: "close" } },
    [WRITE]: written(5),
  });
  let looked = 0;
  const again = Promise.withResolvers<void>();
  const lookup = () => (_: string, __: unknown, answer: (error: null, found: readonly object[]) => void) => {
    looked += 1;
    if (looked === 1) answer(null, [{ address: "127.0.0.1", family: 4 }]);
    else again.resolve();
  };
  const connection = { host: "db.test", port: server.port, ...SIGN_IN, allowInsecureAuth: true };
  const client = createClient(readConnectionOptions({ connection: connection as never }), { lookup } as never);
  closes.push(
    () => client.close(),
    () => server.close(),
  );
  const it = { server, session: { ...sessionOf(server.port), client }, running: new Map(), kills: () => 0 };
  const started = start(it, WRITE);
  await again.promise;
  const [told, { error }] = await Promise.all([started.cancel(), started.ran]);
  expect([told, error?.kind, error?.message]).toEqual([
    true,
    "cancelled",
    "The statement was cancelled before it was sent. Nothing was run.",
  ]);
  expect(server.sent()).toEqual([]);
});

test("a run whose call is over already sends nothing", async () => {
  const it = await double();
  const signal = AbortSignal.abort();
  expect((await refusal(run(it.session, WRITE, { signal }))).message).toEndWith("Nothing was run.");
  expect(it.server.requests).toEqual([]);
});

test("a write whose connection broke behind the stop has no known end", async () => {
  const stop = createStop({} as Client, { isRead: false, deadline: deadline() });
  stop.sending(7);
  void stop.stop("cancelled");
  stop.came("lost");
  expect(await stop.settled()).toBe(false);
  stop.over(false);
});
