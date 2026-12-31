/** One run: what it refuses, how it is stopped, and that nothing opens a topic behind a refusal or a stop. */
import { describe, expect, test } from "bun:test";
import { failureOf } from "../helpers/client";
import { page, texts } from "../helpers/pulsar-server";
import { session, type Session } from "../helpers/run";
import { readResult } from "../helpers/served";

const NAME = "acme/shop/orders";
const READ = { messages: { topic: NAME } };
const LAST = { messages: { topic: NAME, from: "last" } };
const LETS_GO = { retention: { retentionTimeInMinutes: 0, retentionSizeInMB: 0 } };
const stored = { ledgers: [["7", texts(3)]] as const };

describe("a topic whose settings let something go", () => {
  test("is refused by every form of the request, and read with the user's word", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ...stored, ...LETS_GO } } });
    const forms = [
      {},
      { from: "last" },
      { from: { id: "7:0" } },
      { from: { time: "2026-12-01T00:00:00Z" } },
      { mayOpen: false },
    ];
    for (const more of forms) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { message } = await failureOf(run({ messages: { topic: NAME, ...more } }));
      expect(message).toEndWith('Nothing was read. To read it all the same, add "mayOpen": true.');
    }
    await failureOf(run({ subscriptions: { topic: NAME } }));
    expect(server.opened()).toEqual([]);
    expect((await run({ messages: { topic: NAME, mayOpen: true } })).rows).toHaveLength(3);
    expect(server.asked().slice(-5)).toEqual(["partitions", "ledgers", "entry", "entry", "entry"]);
  });

  test("is not opened by a read-only connection, whatever the user writes", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ...stored, ...LETS_GO } } });
    const readOnly = { readOnly: true };
    expect((await failureOf(run(READ, readOnly))).message).toEndWith(
      "A read-only connection reads only topics whose settings keep everything.",
    );
    const before = server.requests.length;
    for (const operation of ["messages", "subscriptions"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const failure = await failureOf(run({ [operation]: { topic: NAME, mayOpen: true } }, readOnly));
      expect(failure).toMatchObject({
        kind: "refused-before-send",
        message:
          "A read-only connection takes no mayOpen, since opening a topic may delete messages. Nothing was sent.",
      });
    }
    expect(server.requests.length).toBe(before);
    server.topics.set(NAME, stored);
    expect((await run(READ, readOnly)).rows).toHaveLength(3);
  });
});

test("a text that is no request is refused before anything is sent", async () => {
  const { run, server, runs } = await session();
  expect(await failureOf(run("SELECT 1", { runId: "a" }))).toMatchObject({ kind: "refused-before-send" });
  expect(server.requests).toEqual([]);
  expect(runs.cancel("a")).toBe(false);
});

test("the requests for the inner state of a topic go one after another", async () => {
  const { run, server } = await session({ topics: { [NAME]: stored } });
  let [open, most] = [0, 0];
  for (const name of ["internal-info", "ledgers", "stats"]) {
    server.answers.set(name, async () => {
      most = Math.max(most, (open += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= 1;
      return "go-on" as const;
    });
  }
  for (const request of [READ, LAST, { subscriptions: { topic: NAME } }]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    await run(request);
  }
  expect(server.asked().filter((name) => ["internal-info", "ledgers", "stats"].includes(name))).toHaveLength(6);
  expect(most).toBe(1);
});

describe("subscriptions", () => {
  test("are a row each by name, with what the server counts", async () => {
    const billing = {
      type: "Shared",
      isDurable: true,
      msgBacklog: 15,
      msgDelayed: 0,
      msgRateOut: 1.5,
      consumers: [{ address: "MARKER" }],
      lastConsumedTimestamp: 1_700_000_000_123,
      lastAckedTimestamp: 0,
      unackedMessages: -5,
    };
    const { run, server } = await session({
      topics: {
        [NAME]: { subscriptions: { billing, "audit/ş %2F": { type: "None", isDurable: false }, c: "MARKER" } },
      },
    });
    const { rows, rowCount } = await run({ subscriptions: { topic: NAME } });
    expect(rows).toEqual([
      {
        name: "audit/ş %2F",
        type: "None",
        durable: false,
        waiting_entries: null,
        delayed: null,
        consumers: null,
        rate_out: null,
        last_consumed: null,
        last_acknowledged: null,
      },
      {
        name: "billing",
        type: "Shared",
        durable: true,
        waiting_entries: 15,
        delayed: 0,
        consumers: 1,
        rate_out: 1.5,
        last_consumed: "2023-11-14T22:13:20.123Z",
        last_acknowledged: null,
      },
      expect.objectContaining({ name: "c", type: null }) as never,
    ]);
    expect(rowCount).toBe(3);
    expect(JSON.stringify(rows)).not.toContain("MARKER");
    expect(server.opened()).toEqual(["stats"]);
  });

  test("of a topic without one are none", async () => {
    const { run } = await session({ topics: { [NAME]: {} } });
    expect(await run({ subscriptions: { topic: NAME } })).toMatchObject({ rows: [], rowCount: 0 });
  });
});

describe("a stop", () => {
  type Order = readonly ("cancel" | "abort")[];
  const ORDERS: readonly Order[] = [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]];
  /** Each request of a read in its turn: the one that is out as the stop comes, and those beside it. */
  const STEPS = [
    [READ, "partitions"],
    [READ, "internal-info"],
    [READ, "retention"],
    [READ, "ledgers"],
    [LAST, "entry-head"],
    [READ, "entry"],
  ] as const;

  async function stopped(own: Session, request: unknown, step: string, order: Order) {
    const call = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    let missing = step.startsWith("entry") ? stored.ledgers[0][1].length : 1;
    own.server.answers.set(step, () => {
      missing -= 1;
      if (missing === 0) resolve();
      return "stall";
    });
    const failure = failureOf(own.run(request, { runId: "a", signal: call.signal }));
    await promise;
    for (const what of order) {
      if (what === "cancel") expect(own.runs.cancel("a")).toBe(true);
      else call.abort();
    }
    return failure;
  }

  test.each(
    STEPS.flatMap(([request, step]) => ORDERS.map((order) => [step, order.join(" then "), request, order] as const)),
  )("while %s is out, by %s, ends the run and sends nothing more", async (step, _name, request, order) => {
    const own = await session({ topics: { [NAME]: stored } });
    expect(await stopped(own, request, step, order)).toMatchObject({
      kind: "cancelled",
      message: "The run was stopped.",
    });
    const sent = own.server.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(own.server.requests.length).toBe(sent);
    // The name is free, and the connection goes on.
    own.server.answers.clear();
    expect((await own.run(READ, { runId: "a" })).rows).toHaveLength(3);
  });

  test("behind a failure leaves the failure its own words", async () => {
    const own = await session({ topics: { [NAME]: stored } });
    own.server.answers.set("ledgers", page(503));
    const failure = failureOf(own.run(READ, { runId: "a" }));
    void failure.then(() => own.runs.cancel("a"));
    expect((await failure).message).toBe("The server or its proxy cannot answer now.");
    expect(own.runs.cancel("a")).toBe(false);
  });

  test("of a later part ends that part", async () => {
    const own = await session({ topics: { [NAME]: { ledgers: [["7", texts(1_500)]] } } });
    const answer = await own.execute(READ, { runId: "a" });
    own.server.answers.set("entry", () => "stall");
    const failure = failureOf(readResult(answer));
    setTimeout(() => own.runs.cancel("a"), 20);
    expect((await failure).kind).toBe("cancelled");
    expect(own.runs.cancel("a")).toBe(false);
  });
});

test("a result that is closed while a part is out ends its requests", async () => {
  const own = await session({ topics: { [NAME]: { ledgers: [["7", texts(1_500)]] } } });
  const { results } = await own.execute(READ, { runId: "a" });
  const [result] = results;
  const { promise: asked, resolve } = Promise.withResolvers<void>();
  own.server.answers.set("entry", () => {
    resolve();
    return "stall";
  });
  const batch = { maxRows: 1_000, maxBytes: 4_194_304, measure: () => 1 };
  await result?.next(batch);
  const failure = failureOf(Promise.resolve(result?.next(batch)));
  await asked;
  const started = performance.now();
  await result?.close();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect((await failure).kind).toBe("cancelled");
  expect(own.runs.cancel("a")).toBe(false);
});

test("a run that failed leaves no request of its round behind", async () => {
  const own = await session({ topics: { [NAME]: { ledgers: [["7", texts(8)]] } } });
  own.server.answers.set("entry", ({ path }) => (path.endsWith("/0") ? page(503) : "stall"));
  expect((await failureOf(own.run(READ))).kind).toBe("database");
  while (own.server.sockets.open > 2) {
    // oxlint-disable-next-line no-await-in-loop -- waits until the server saw the sockets close.
    await new Promise(setImmediate);
  }
});
