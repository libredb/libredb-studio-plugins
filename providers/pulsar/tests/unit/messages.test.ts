/** Reads of messages against a server that holds ledgers: every start, every page and every way an entry is not there. */
import { describe, expect, test } from "bun:test";
import { batchEntry } from "../helpers/batch";
import { failureOf } from "../helpers/client";
import { type FakeEntry, type FakeTopic, page, reason, texts } from "../helpers/pulsar-server";
import { type RunOptions, session } from "../helpers/run";
import { type ReadResult, readResult } from "../helpers/served";

const NAME = "acme/shop/orders";
const batchTexts = (count: number, before: string): FakeEntry =>
  batchEntry(Array.from({ length: count }, (_, at) => ({ value: `${before}${at}` })));
/** 3:0 to 3:2, a batch of five and one of four in 5, two in 9, which is written to. */
const MIXED: FakeTopic = {
  ledgers: [
    ["3", texts(3, (at) => `a${at}`)],
    ["5", [batchTexts(5, "b"), batchTexts(4, "c")]],
    ["9", texts(2, (at) => `d${at}`)],
  ],
};
const ALL = ["a0", "a1", "a2", "b0", "b1", "b2", "b3", "b4", "c0", "c1", "c2", "c3", "d0", "d1"];
const values = ({ rows }: ReadResult) => rows.map(({ value }) => value);
const read = (members: Record<string, unknown> = {}) => ({ messages: { topic: NAME, ...members } });
const mixed = () => session({ topics: { [NAME]: { ...MIXED } } });

describe("a read", () => {
  test("from the first message has every one, once, and their number", async () => {
    const { run, server } = await mixed();
    const result = await run(read());
    expect(values(result)).toEqual(ALL);
    expect(result).toMatchObject({ rowCount: 14, notices: [], later: [], boundApplied: false });
    expect(result.rows.map(({ id }) => id).slice(2, 5)).toEqual(["3:2", "5:0:0", "5:0:1"]);
    expect(server.asked().slice(0, 5)).toEqual([
      "partitions",
      "internal-info",
      "retention",
      "global-retention",
      "ledgers",
    ]);
    expect(server.opened()).toEqual(["ledgers", ...Array.from({ length: 7 }, () => "entry")]);
  });

  test("ends at its limit, which is then its whole", async () => {
    const { run, server } = await mixed();
    const result = await run(read({ limit: 5 }));
    expect([values(result), result.rowCount]).toEqual([ALL.slice(0, 5), 5]);
    expect(server.opened().filter((name) => name === "entry").length).toBeLessThanOrEqual(5);
  });

  test.each([
    ["3:1", 1],
    ["5:0", 3],
    ["5:0:3", 6],
    ["5:1:0", 8],
    ["5:1:9", 12],
    ["4:0", 3],
    ["9:1", 13],
    ["9:2", 14],
    ["10:0", 14],
  ])("from the id %s starts at that message or the first one behind it", async (id, from) => {
    const { run } = await mixed();
    expect(values(await run(read({ from: { id } })))).toEqual(ALL.slice(from));
  });

  test.each([1, 2, 3, 5, 6, 7, 11, 13, 14, 15, 100])("of the last %d has those and no other", async (limit) => {
    const { run } = await mixed();
    expect(values(await run(read({ from: "last", limit })))).toEqual(ALL.slice(-limit));
  });

  test("from a time starts where the server says", async () => {
    const { run, server } = await mixed();
    const asked: string[] = [];
    const answers = { "1000": [5, 1], "2000": [-1, -1], "3000": [9, 2], "4000": [3, 0] } as const;
    server.topics.set(NAME, {
      ...MIXED,
      atTime(ms) {
        asked.push(ms);
        const [ledgerId, entryId] = answers[ms as keyof typeof answers];
        return { ledgerId, entryId, partitionIndex: -1 };
      },
    });
    const from = async (seconds: number) =>
      values(await run(read({ from: { time: `1970-01-01T00:00:0${seconds}Z` } })));
    expect(await from(1)).toEqual(ALL.slice(8));
    expect(await from(2)).toEqual(ALL);
    expect(await from(3)).toEqual([]);
    expect(await from(4)).toEqual(ALL);
    expect(asked).toEqual(["1000", "2000", "3000", "4000"]);
  });

  test("of an empty topic is empty and whole", async () => {
    const { run } = await session({ topics: { [NAME]: { ledgers: [["7", []]] } } });
    for (const from of ["first", "last"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await run(read({ from }))).toMatchObject({ rows: [], rowCount: 0 });
    }
  });

  test("keeps every digit of a ledger's number", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["9007199254740993", texts(2)]] } } });
    expect((await run(read())).rows.map(({ id }) => id)).toEqual(["9007199254740993:0", "9007199254740993:1"]);
    expect(server.requests.at(-1)?.path).toContain("/ledger/9007199254740993/entry/1");
  });

  test("passes over the markers of the server", async () => {
    const marker: FakeEntry = { headers: { "marker-type": "21" } };
    const entries = [marker, ...texts(2), marker, marker, ...texts(1, () => "end"), marker];
    const { run } = await session({ topics: { [NAME]: { ledgers: [["7", entries]] } } });
    expect(values(await run(read()))).toEqual(["m0", "m1", "end"]);
    expect(values(await run(read({ from: "last", limit: 2 })))).toEqual(["m1", "end"]);
  });
});

describe("a page", () => {
  const paged = async (size: number, change: (at: number) => void = () => undefined, request = read()) => {
    const { run, server } = await mixed();
    const seen: unknown[] = [];
    const counts: unknown[] = [];
    for (let offset = 0; ; offset += size) {
      // The host asks for one row more than it shows, by which it knows that there is a next page.
      const options: RunOptions = { page: { limit: size + 1, offset } };
      // oxlint-disable-next-line no-await-in-loop -- one page after another.
      const result = await run(request, options);
      seen.push(...values(result).slice(0, size));
      counts.push(result.rowCount);
      if (result.rows.length <= size) return { seen, counts, server };
      change(offset);
    }
  };

  test.each([1, 2, 3, 4, 5, 7, 13])("of %d goes on behind the last message, also inside a batch", async (size) => {
    const { seen, counts } = await paged(size);
    expect(seen).toEqual(ALL);
    expect(counts.every((count) => count === undefined)).toBe(true);
  });

  test("of a read from inside a batch misses nothing and repeats nothing", async () => {
    expect((await paged(2, undefined, read({ from: { id: "5:0:1" } }))).seen).toEqual(ALL.slice(4));
    expect((await paged(2, undefined, read({ from: "last", limit: 8 }))).seen).toEqual(ALL.slice(-8));
  });

  test("asks for the settings again before it asks for a message", async () => {
    const { run, server } = await mixed();
    await run(read(), { page: { limit: 3, offset: 0 } });
    const before = server.requests.length;
    server.topics.set(NAME, { ...MIXED, retention: { retentionTimeInMinutes: 5, retentionSizeInMB: -1 } });
    const failure = await failureOf(run(read(), { page: { limit: 3, offset: 3 } }));
    expect(failure.message).toContain("by its settings the server may then delete");
    expect(server.asked().slice(before)).toEqual(["internal-info", "retention"]);
    // The page is still held, and goes on once the settings are what they were.
    server.topics.set(NAME, MIXED);
    expect(values(await run(read(), { page: { limit: 3, offset: 3 } }))).toEqual(ALL.slice(3, 6));
  });

  test("of rows that are held asks for nothing", async () => {
    const { run, execute, server } = await mixed();
    const { results } = await execute(read(), { page: { limit: 6, offset: 0 } });
    const measure = () => 1;
    expect((await results[0]?.next({ maxRows: 2, maxBytes: 1e6, measure }))?.rows).toHaveLength(2);
    await results[0]?.close();
    const before = server.requests.length;
    expect(values(await run(read(), { page: { limit: 2, offset: 2 } }))).toEqual(ALL.slice(2, 4));
    expect(server.requests.length).toBe(before);
  });

  test("beside a writer reads what was there when the read began", async () => {
    const { run, server } = await mixed();
    const first = await run(read(), { page: { limit: 13, offset: 0 } });
    server.topics.set(NAME, {
      ledgers: [...(MIXED.ledgers ?? []).slice(0, 2), ["9", texts(20, (at) => `d${at}`)], ["12", texts(5)]],
    });
    const second = await run(read(), { page: { limit: 13, offset: 13 } });
    expect([...values(first), ...values(second)]).toEqual(ALL);
  });

  test("that nobody holds any more is refused before anything is sent", async () => {
    const { run, server } = await mixed();
    const failure = await failureOf(run(read(), { page: { limit: 3, offset: 3 } }));
    expect(failure.kind).toBe("offset-unsupported");
    expect(server.requests).toEqual([]);
  });
});

describe("an entry that is not there", () => {
  const GONE = "The server deleted messages of this topic while it was read.";

  test("ends its ledger and no other, and is told once", async () => {
    const { run, server } = await mixed();
    const lost = reason(404, "Message id not found");
    server.answers.set("entry", ({ path }) => (path.includes("/ledger/3/") && !path.endsWith("/0") ? lost : "go-on"));
    const result = await run(read());
    expect(values(result)).toEqual(["a0", ...ALL.slice(3)]);
    expect(result.notices).toEqual([GONE]);
    expect(result.rowCount).toBe(12);
  });

  test("between two parts is told as the result is closed", async () => {
    const topics = {
      [NAME]: {
        ledgers: [
          ["3", texts(1_200)],
          ["9", texts(3, (at) => `d${at}`)],
        ],
      } as FakeTopic,
    };
    const { execute, server } = await session({ topics });
    const answer = await execute(read());
    server.answers.set("entry", ({ path }) =>
      path.includes("/ledger/3/") ? reason(500, "Message: LastConfirmedEntry is 3:9") : "go-on",
    );
    const result = await readResult(answer);
    expect([answer.warnings, result.rows.length, result.later]).toEqual([[], 1_003, [GONE]]);
    // The rest of the ledger is not asked for entry by entry.
    expect(server.requests.filter(({ name }) => name === "entry").length).toBeLessThan(1_020);
  });

  test("backwards from the end leaves the rest of its ledger", async () => {
    const ledgers: FakeTopic["ledgers"] = [
      ["3", texts(3)],
      ["9", texts(400, (at) => `d${at}`)],
    ];
    const { run, server } = await session({ topics: { [NAME]: { ledgers } } });
    for (const name of ["entry", "entry-head"]) {
      server.answers.set(name, ({ path, method }) =>
        !path.includes("/ledger/9/") ? "go-on" : method === "HEAD" ? page(404) : reason(404, "Message id not found"),
      );
    }
    const result = await run(read({ from: "last", limit: 200 }));
    expect([result.rows.length, result.notices]).toEqual([3, [GONE]]);
    expect(server.requests.filter(({ name }) => name === "entry-head").length).toBeLessThan(20);
  });

  test("backwards from the end is passed over as well", async () => {
    const { run, server } = await mixed();
    server.answers.set("entry-head", ({ path }) => (path.includes("/ledger/9/") ? page(404) : "go-on"));
    server.answers.set("entry", ({ path }) =>
      path.includes("/ledger/9/") ? reason(404, "Message id not found") : "go-on",
    );
    const result = await run(read({ from: "last", limit: 2 }));
    expect([values(result), result.notices]).toEqual([["c2", "c3"], [GONE]]);
  });
});

describe("an entry the server has no answer for", () => {
  const some = (count: number, ...lost: readonly number[]) =>
    texts(count).map((entry, at) => (lost.includes(at) ? { answer: page(at % 2 === 0 ? 431 : 500) } : entry));

  test("is a row by its place, and the read goes on", async () => {
    const { run } = await session({ topics: { [NAME]: { ledgers: [["7", some(10, 2, 5)]] } } });
    const result = await run(read());
    expect(result.rows).toHaveLength(10);
    expect(result.rows[2]).toMatchObject({ id: "7:2", value: null, size: null, state: "not answered by the server" });
    expect(result.notices).toEqual([
      "The server did not answer for 2 messages, and they are shown without their content.",
    ]);
    expect(values(await run(read({ from: "last", limit: 5 })))).toEqual([null, "m6", "m7", "m8", "m9"]);
  });

  test("and one it fails on with a reason is such a row too, and not one that was deleted", async () => {
    // A HEAD of either has the same status and type, and no reason.
    const failed = { answer: reason(500, "Message: MARKER cannot be unpacked") };
    const entries = [...texts(3), failed, failed, ...texts(1, () => "end")];
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["7", entries]] } } });
    for (const request of [read(), read({ from: "last", limit: 50 })]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const result = await run(request);
      expect(values(result)).toEqual(["m0", "m1", "m2", null, null, "end"]);
      expect(result.rows[3]).toMatchObject({ id: "7:3", state: "not answered by the server" });
      expect(result.notices).toEqual([
        "The server did not answer for 2 messages, and they are shown without their content.",
      ]);
    }
    server.topics.set(NAME, { ledgers: [["7", Array.from({ length: 12 }, () => failed)]] });
    const { message } = await failureOf(run(read({ from: "last", limit: 50 })));
    expect(message).toStartWith("The server left too many messages of this page unanswered.");
  });

  test("because the topic was closed at that moment is asked for once more, and is whole", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["7", texts(6)]] } } });
    for (const request of [read(), read({ from: "last", limit: 6 })]) {
      const failed = new Set<string>();
      for (const name of ["entry", "entry-head"]) {
        server.answers.set(name, ({ path, method }) => {
          if (failed.has(`${method} ${path}`)) return "go-on";
          failed.add(`${method} ${path}`);
          return reason(500, "Message: Managed ledger was already closed");
        });
      }
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const result = await run(request);
      expect([values(result), result.notices]).toEqual([["m0", "m1", "m2", "m3", "m4", "m5"], []]);
    }
  });

  test("fails the run at the ninth one, forwards and backwards", async () => {
    const lost = Array.from({ length: 9 }, (_, at) => at * 2);
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["7", some(30, ...lost)]] } } });
    const sentence =
      "The server left too many messages of this page unanswered. Start behind them with from and an id.";
    expect(await failureOf(run(read()))).toMatchObject({ kind: "database", message: sentence });
    const before = server.asked().filter((name) => name === "entry").length;
    expect((await failureOf(run(read({ from: "last", limit: 30 })))).message).toBe(sentence);
    // On the way back already, with none of them asked for once more.
    expect(server.asked().filter((name) => name === "entry")).toHaveLength(before);
    server.topics.set(NAME, { ledgers: [["7", some(30, ...lost.slice(1))]] });
    expect((await run(read())).rows).toHaveLength(30);
  });

  test("in another way fails the run, and no row before it is lost to the next page", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["7", texts(20)]] } } });
    await run(read(), { page: { limit: 8, offset: 0 } });
    server.answers.set("entry", page(503));
    expect((await failureOf(run(read(), { page: { limit: 8, offset: 8 } }))).kind).toBe("database");
    server.answers.delete("entry");
    expect(values(await run(read(), { page: { limit: 8, offset: 8 } }))).toEqual(
      Array.from({ length: 8 }, (_, at) => `m${at + 8}`),
    );
  });

  test("in a later part of a later page leaves that page to be asked for again from its start", async () => {
    const { run, server } = await session({ topics: { [NAME]: { ledgers: [["7", texts(3_000)]] } } });
    const later = { limit: 2_500, offset: 8 };
    await run(read(), { page: { limit: 8, offset: 0 } });
    server.answers.set("entry", ({ path }) => (path.endsWith("/2100") ? page(503) : "go-on"));
    expect((await failureOf(run(read(), { page: later }))).kind).toBe("database");
    server.answers.delete("entry");
    const { rows } = await run(read(), { page: later });
    expect([rows.length, rows[0]?.value, rows.at(-1)?.value]).toEqual([2_500, "m8", "m2507"]);
  });
});

describe("a topic with partitions", () => {
  const topics: Record<string, FakeTopic> = {
    [NAME]: { partitions: 3 },
    [`${NAME}-partition-0`]: { ledgers: [["1", texts(1, () => "p0")]] },
    [`${NAME}-partition-2`]: { ledgers: [["2", texts(1, () => "p2")]] },
  };

  test("is read by the number of one, which stands behind the id", async () => {
    const { run } = await session({ topics });
    const { rows, columns } = await run(read({ partition: 2 }));
    expect(columns.slice(0, 3)).toEqual(["id", "partition", "published"]);
    expect(rows).toMatchObject([{ id: "2:0", partition: 2, value: "p2" }]);
    const direct = await run({ messages: { topic: `${NAME}-partition-2` } });
    expect(direct.rows).toMatchObject([{ id: "2:0", value: "p2" }]);
  });

  test("is refused without a number of one that is there, with nothing opened", async () => {
    const { run, server } = await session({ topics: { ...topics, "acme/shop/one": { partitions: 1 } } });
    for (const members of [{}, { partition: 3 }]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect((await failureOf(run(read(members)))).message).toBe(
        "This topic has 3 partitions. Give partition from 0 to 2. Nothing was read.",
      );
    }
    expect((await failureOf(run({ messages: { topic: "acme/shop/one" } }))).message).toBe(
      "This topic has 1 partition. Give partition 0. Nothing was read.",
    );
    server.topics.set(NAME, MIXED);
    expect((await failureOf(run(read({ partition: 0 })))).message).toBe(
      "This topic has no partitions. Leave partition out. Nothing was read.",
    );
    expect(server.opened()).toEqual([]);
  });
});

test("a batch larger than is kept of an entry shows what is there of it, and no number for the whole", async () => {
  const megabyte = "x".repeat(1_048_576);
  const batch = batchEntry(Array.from({ length: 12 }, () => ({ value: megabyte })));
  const { run } = await session({ topics: { [NAME]: { ledgers: [["7", [batch, ...texts(1)]]] } } });
  const result = await run(read());
  expect(result.rows.map(({ id }) => id)).toEqual([...Array.from({ length: 8 }, (_, at) => `7:0:${at}`), "7:1"]);
  expect(result.rowCount).toBeUndefined();
  expect(result.notices).toContain(
    "1 batch could not be read to its end, and the messages behind that place are not shown.",
  );
});

describe("a run of large messages", () => {
  test("ends at 64 MiB and says how to go on, and a next page goes on all the same", async () => {
    const large = Buffer.alloc(4 * 1_048_576, "x");
    const entries = Array.from({ length: 40 }, () => ({ body: large }));
    const { run } = await session({ topics: { [NAME]: { ledgers: [["7", entries]] } } });
    const first = await run(read());
    expect([first.rows.length, first.boundApplied, first.rowCount]).toEqual([16, true, undefined]);
    expect([...first.notices, ...first.later].at(-1)).toBe(
      "The result ends here because its messages are large: 64 MiB were read. To go on, run it again with from and the id of the last row.",
    );
    const second = await run(read(), { page: { limit: 10, offset: 16 } });
    expect(second.rows[0]?.id).toBe("7:16");
    expect(second.rows).toHaveLength(10);
  });
});

test("a topic that is not there is told as that, and nothing is opened", async () => {
  const { run, server } = await session();
  expect(await failureOf(run(read()))).toMatchObject({ kind: "query", message: "The topic does not exist." });
  server.answers.set("partitions", page(500));
  expect((await failureOf(run(read()))).message).toBe("The topic does not exist, or the server cannot read it now.");
  expect(server.opened()).toEqual([]);
});
