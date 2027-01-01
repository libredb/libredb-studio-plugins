/** Messages read page by page over a store that answers as Graylog does. */
import { describe, expect, test } from "bun:test";
import { pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { readMessages } from "../../src/messages";
import { createPositions, type Positions } from "../../src/positions";
import type { RequestOf } from "../../src/request";
import { createRuns } from "../../src/runs";
import { type MessageStore, messageStore, type StoredMessage } from "../helpers/message-store";
import { answered, RED, refused, searchAnswer } from "../helpers/scripted";

const NOW = 1798754645000;
const SECOND = 1_000;
const REQUEST: RequestOf<"messages"> = {
  form: "messages",
  query: "app:shop",
  start: NOW - 3_600 * SECOND,
  end: NOW,
  streams: [],
  direction: "backward",
  rangeStated: true,
};
const all = { maxRows: 100_000, maxBytes: 1_000_000_000, measure: () => 1 };

interface Reading {
  readonly request?: Partial<RequestOf<"messages">>;
  readonly statement?: string;
  readonly positions?: Positions;
  readonly page?: { readonly limit: number; readonly offset: number } | { readonly unlimited: true };
  readonly run?: ReturnType<ReturnType<typeof createRuns>["start"]>;
}
const start = (send: Send, { request, statement = "text", positions, page, run }: Reading = {}) =>
  readMessages({
    send,
    positions: positions ?? createPositions(),
    run: run ?? createRuns().start(undefined),
    request: { ...REQUEST, ...request },
    statement,
    page: page ?? { unlimited: true },
  });

async function drain(source: ResultSource): Promise<readonly (readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a source answers one pull at a time.
    const batch = await source.next(all);
    rows.push(...batch.rows);
    if (batch.done) return rows;
  }
}

/** Every page as Studio asks for them: one row more than it shows, and the next page begins with that row. */
async function paged(store: MessageStore, size: number, reading: Reading = {}, between?: (page: number) => void) {
  const positions = reading.positions ?? createPositions();
  const rows: (readonly unknown[])[] = [];
  /** What each page said. */
  const said: string[][] = [];
  for (let page = 0; ; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- a page begins where the one before it ended.
    const { source, warnings = [] } = await start(store.send, {
      ...reading,
      positions,
      page: { limit: size + 1, offset: page * size },
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const read = await drain(source);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const end = await source.close();
    said.push([...warnings, ...(end?.warnings ?? [])].map(({ message }) => message));
    rows.push(...read.slice(0, size));
    if (read.length <= size) return { rows, said, messages: said.flat() };
    between?.(page);
  }
}

const texts = (rows: readonly (readonly unknown[])[]) => rows.map(([, line]) => line);
const messagesOf = ({ warnings = [] }: { readonly warnings?: readonly { readonly message: string }[] }) =>
  warnings.map(({ message }) => message);
/** `count` messages, one a second, the last one a second ago. */
const everySecond = (count: number, more: Partial<StoredMessage> = {}): StoredMessage[] =>
  Array.from({ length: count }, (_, at) => ({ ms: NOW - (count - at) * SECOND, text: `line ${at}`, ...more }));
const at = (ms: number, count: number, more: Partial<StoredMessage> = {}): StoredMessage[] =>
  Array.from({ length: count }, (_, index) => ({ ms, text: `at ${ms} ${index}`, ...more }));

/** A repeatable sequence of numbers below 1. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** What is wrong with `rows` as a read of `store` in `direction`: nothing where each is there once and in order. */
function wrongWith(rows: readonly (readonly unknown[])[], expected: number, direction: string, unique = true) {
  const times = rows.map(([time]) => String(time));
  const sorted = direction === "forward" ? times.toSorted() : times.toSorted().toReversed();
  return {
    missing: expected - rows.length,
    twice: unique ? rows.length - new Set(texts(rows)).size : 0,
    unordered: times.some((time, index) => time !== sorted[index]),
  };
}
const RIGHT = { missing: 0, twice: 0, unordered: false };

const EDGE = NOW - 100 * SECOND;
/** 1,200 messages at one millisecond, a part of them in two index sets, with others before, behind and around it. */
const BURST: readonly StoredMessage[] = [
  ...Array.from({ length: 1_000 }, (_, index) => ({ ms: EDGE, text: `burst ${index}`, order: index })),
  ...Array.from({ length: 200 }, (_, index) => ({
    ms: EDGE,
    text: `copy ${index}`,
    order: index * 5,
    index: "bank_0",
  })),
  ...at(EDGE - 1, 10),
  ...at(EDGE + 1, 10),
  ...everySecond(600).filter(({ ms }) => ms !== EDGE),
];

describe.each(["backward", "forward"] as const)("%s", (direction) => {
  test.each([1, 7, 100, 500, 5_000])("pages of %i show each message once and in order", async (size) => {
    const messages = size === 1 ? BURST.slice(950, 1_230) : BURST;
    const read = await paged(messageStore(messages), size, { request: { direction } });
    expect(wrongWith(read.rows, messages.length, direction)).toEqual(RIGHT);
    expect(read.messages).toEqual([]);
  });

  test("random stores are read whole, whatever share a millisecond or come twice", async () => {
    const random = sequence(5);
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
    for (let round = 0; round < 3_000; round += 1) {
      const messages: StoredMessage[] = [];
      const width = pick([1, 3, 50]);
      for (let order = 0, count = Math.floor(random() * 60); order < count; order += 1) {
        const ms = Math.floor(random() * width);
        messages.push({ ms, text: `a ${order}`, order });
        if (random() < 0.3) messages.push({ ms, text: `b ${order}`, order, index: "bank_0" });
      }
      const size = pick([1, 2, 3, 10]);
      // oxlint-disable-next-line no-await-in-loop -- one store at a time.
      const { rows } = await paged(messageStore(messages), size, { request: { direction, start: 0, end: 60 } });
      expect({ round, ...wrongWith(rows, messages.length, direction) }).toEqual({ round, ...RIGHT });
    }
    // 3,000 stores take a second here, and more than the usual five on a slow machine.
  }, 60_000);

  test("messages that arrive between two pages at the millisecond it stands at are read once", async () => {
    const random = sequence(11);
    for (let round = 0; round < 300; round += 1) {
      const store = messageStore(
        Array.from({ length: 30 }, (_, order) => ({ ms: 5 + (order % 2), text: `a ${order}`, order: order * 10 })),
      );
      // oxlint-disable-next-line no-await-in-loop -- one store at a time.
      const { rows } = await paged(store, 4, { request: { direction, start: 0, end: 60 } }, (page) => {
        // A place in front of the edge, where it is still in front of it in the order it is read in.
        const last = direction === "backward" ? 5 : 6;
        store.messages.push({ ms: last, text: `late ${page}`, order: Math.floor(random() * 300) + 0.5 });
      });
      const seen = texts(rows).filter((text) => String(text).startsWith("a "));
      expect([round, seen.length, new Set(texts(rows)).size]).toEqual([round, 30, rows.length]);
    }
  });

  test("12,000 at one millisecond are read up to 10,000, said once, and the read goes on behind them", async () => {
    const messages = [...at(EDGE, 12_000), ...at(EDGE - 5, 3), ...at(EDGE + 5, 3)];
    const store = messageStore(messages);
    const read = await paged(store, 3_000, { request: { direction } });
    expect(texts(read.rows).filter((text) => String(text).includes(` ${EDGE} `))).toHaveLength(10_000);
    expect([read.rows.length, new Set(texts(read.rows)).size]).toEqual([10_006, 10_006]);
    expect(read.messages).toEqual([
      "A search reaches at most 10,000 messages of one millisecond, and more stand at 2026-12-31T22:02:25.000Z, so some of them are missing here. Narrow the query to see them.",
    ]);
  });

  test("exactly 10,000 at one millisecond are all there are", async () => {
    const store = messageStore([...at(EDGE, 10_000), ...at(EDGE - 5, 3), ...at(EDGE + 5, 3)]);
    const read = await paged(store, 4_000, { request: { direction } });
    expect([read.rows.length, read.messages]).toEqual([10_006, []]);
  });

  test("the first and the last millisecond of the range are inside, and no more", async () => {
    const messages = [...at(REQUEST.start - 1, 2), ...at(REQUEST.start, 3), ...at(NOW - 1, 3), ...at(NOW, 2)];
    const { rows } = await paged(messageStore(messages), 2, { request: { direction } });
    expect(wrongWith(rows, 6, direction)).toEqual(RIGHT);
  });
});

test("the newest message comes first, with its fields behind its text", async () => {
  const store = messageStore([
    { ms: NOW - 2, text: "a", fields: { app: "shop", env: "prod" } },
    { ms: NOW - 1, text: "b", fields: { app: "shop", took_ms: 5, streams: ["s"] } },
  ]);
  const { source, pageApplied } = await start(store.send);
  expect(source.columns.map(({ name }) => name)).toEqual(["time", "line", "app", "env", "took_ms", "streams", "_id"]);
  expect(await drain(source)).toEqual([
    ["2026-12-31T22:04:04.999Z", "b", "shop", undefined, 5, ["s"], `id-${NOW - 1}-1`],
    ["2026-12-31T22:04:04.998Z", "a", "shop", "prod", undefined, undefined, `id-${NOW - 2}-0`],
  ]);
  expect(source.sparseRows).toBeTrue();
  expect(pageApplied).toBeFalse();
  expect(await source.close()).toEqual({ rowCount: 2 });
});

describe("what is asked for", () => {
  test("a hundred messages and one, then as many as fit, and nothing before a pull needs it", async () => {
    const store = messageStore(everySecond(3_000));
    const { source } = await start(store.send, { request: { streams: ["6b371bce449fd658c3ae41f6"] } });
    expect(store.searches).toEqual([
      {
        query: "app:shop",
        from: "2026-12-31T21:04:05.000Z",
        to: "2026-12-31T22:04:05.000Z",
        streams: ["6b371bce449fd658c3ae41f6"],
        type: { id: "m", type: "messages", limit: 101, offset: 0, sort: [{ field: "timestamp", order: "DESC" }] },
      },
    ]);
    expect(await drain(source)).toHaveLength(3_000);
    // From the second on: the last message that was read, 500 and the one behind them.
    expect(store.windows().slice(0, 3)).toEqual([
      [0, 101],
      [0, 502],
      [0, 502],
    ]);
    expect(store.windows()).toHaveLength(7);
    expect(await source.close()).toEqual({ rowCount: 3_000 });
  });

  test("no message is asked for again but the last and the one behind it, also at one millisecond", async () => {
    const store = messageStore(at(EDGE, 3_750));
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(3_750);
    expect(store.windows().slice(0, 4)).toEqual([
      [0, 101],
      [99, 502],
      [600, 502],
      [1_101, 502],
    ]);
    const asked = store.windows().reduce((sum, [offset, limit]) => sum + Math.min(limit, 3_750 - offset), 0);
    expect(asked).toBeLessThan(3_750 + 2 * store.windows().length);
  });

  test("the last read being another one reads the millisecond again in parts, and no more than that", async () => {
    const store = messageStore([...at(EDGE, 3_000), ...at(EDGE - 1, 100)]);
    const { rows } = await paged(store, 2_000, {}, () => {
      // It comes before all that were read there.
      store.messages.push({ ms: EDGE, text: "late", order: -1 });
    });
    expect([rows.length, new Set(texts(rows)).size, texts(rows).includes("late")]).toEqual([3_101, 3_101, true]);
    expect(Math.max(...store.windows().map(([, limit]) => limit))).toBe(502);
    expect(store.windows().length).toBeLessThan(18);
  });

  test("a page asks for its own rows, and the range stays the first page's", async () => {
    const store = messageStore(everySecond(1_000));
    const positions = createPositions();
    await paged(store, 300, { positions }, () => {
      // Messages that came in the meantime, in front of the place the read stands at.
      store.messages.push({ ms: NOW - 1, text: "late" }, { ms: NOW + 5, text: "later" });
    });
    expect(store.searches.every(({ from }) => from === "2026-12-31T21:04:05.000Z")).toBeTrue();
    expect(store.windows().slice(0, 2)).toEqual([
      [0, 101],
      [0, 203],
    ]);
    const { rows } = await paged(store, 300, { positions });
    expect(texts(rows)).toContain("late");
    expect(texts(rows)).not.toContain("later");
  });
});

describe("the limit that is written", () => {
  const cut = (limit: number) =>
    `The first ${limit} messages are shown, as limit says, and more match. Raise limit, or leave it out to page through them.`;

  test.each([
    [50, 50, []],
    [51, 50, [cut(50)]],
    [250, 250, []],
    [251, 250, [cut(250)]],
  ])("over %i messages, %i shown", async (stored, limit, messages) => {
    const { rows, messages: said } = await paged(messageStore(everySecond(stored)), 500, { request: { limit } });
    expect([rows.length, said]).toEqual([limit, messages]);
    for (const size of [20, 30]) {
      // oxlint-disable-next-line no-await-in-loop -- one size at a time.
      const paging = await paged(messageStore(everySecond(stored)), size, { request: { limit } });
      expect([paging.rows.length, paging.messages]).toEqual([limit, messages]);
    }
  });

  test("is known to be cut with the answer where it is known then", async () => {
    const { warnings } = await start(messageStore(everySecond(60)).send, { request: { limit: 50 } });
    expect(messagesOf({ warnings })).toEqual([cut(50)]);
  });

  test("is said once where the last page begins with the last row of the one before", async () => {
    const { rows, messages } = await paged(messageStore(everySecond(80)), 50, { request: { limit: 51 } });
    expect([rows.length, messages.length]).toEqual([51, 1]);
  });
});

describe("the size of an answer", () => {
  const KIB = 1_024;

  test("makes the parts behind it, 501 messages of 200 KB in parts of 2 MiB", async () => {
    for (const direction of ["backward", "forward"] as const) {
      const store = messageStore(everySecond(600, { size: 200_000 }));
      const page = { limit: 501, offset: 0 };
      // oxlint-disable-next-line no-await-in-loop -- one direction at a time.
      const { source } = await start(store.send, { page, request: { direction } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await drain(source)).toHaveLength(501);
      expect(store.windows().slice(0, 3)).toEqual([
        [0, 101],
        [0, 12],
        [0, 12],
      ]);
      expect(store.windows()).toHaveLength(42);
    }
  });

  test("lowers the parts for the rest of the page where one was too large", async () => {
    const messages = everySecond(600).map((each, index) =>
      index >= 200 && index < 230 ? { ...each, size: 2_000 * KIB } : each,
    );
    for (const direction of ["backward", "forward"] as const) {
      const store = messageStore(messages);
      let refusals = 0;
      const send: Send = (request) =>
        store.send(request).catch((error: unknown) => {
          refusals += 1;
          throw error;
        });
      // oxlint-disable-next-line no-await-in-loop -- one direction at a time.
      const { source } = await start(send, { page: { limit: 501, offset: 0 }, request: { direction } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(wrongWith(await drain(source), 501, direction)).toEqual(RIGHT);
      expect(refusals).toBeLessThan(3);
      expect(store.searches.length).toBeLessThan(100);
    }
  });

  test("goes down to one message, and to one without the next", async () => {
    const pairs = messageStore(everySecond(6, { size: 15_000 * KIB }));
    expect((await paged(pairs, 500)).rows).toHaveLength(6);
    expect(pairs.windows().slice(0, 4)).toEqual([
      [0, 101],
      [0, 11],
      [0, 2],
      [0, 3],
    ]);
    expect(pairs.windows().at(-1)).toEqual([0, 2]);
    const largest = messageStore(everySecond(3, { size: 40_000 * KIB }));
    await expect(start(largest.send)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "The messages here are larger than one request may take, 32 MiB, even one at a time. Narrow the query to leave them out.",
    });
    expect(largest.windows()).toEqual([
      [0, 101],
      [0, 11],
      [0, 2],
      [0, 1],
    ]);
  });

  test("counts what is read again where a millisecond changed, by number and by size", async () => {
    const store = messageStore([...at(EDGE, 400, { size: 100_000 }), ...everySecond(20)]);
    const read = await paged(store, 300, {}, () => {
      store.messages.push({ ms: EDGE, text: "late", order: 1_000, size: 100_000 });
    });
    expect([read.rows.length, new Set(texts(read.rows)).size]).toEqual([421, 421]);
    // 300 that were read and those behind them would be 30 MB in one answer.
    const sizes = store
      .windows()
      .slice(2)
      .map(([, limit]) => limit);
    expect(Math.max(...sizes)).toBeLessThan(30);
  });
});

describe("a read without a page", () => {
  const BOUND = "messages are read, the most one call takes, and more match. Read the rest with a narrower range.";

  test("ends at 10,000 messages, and says so where more match", async () => {
    for (const [stored, end] of [
      [10_000, { rowCount: 10_000 }],
      [10_001, { boundApplied: true as const, warnings: [{ message: `The first 10,000 ${BOUND}` }] }],
    ] as const) {
      const store = messageStore(
        Array.from({ length: stored }, (_, order) => ({ ms: NOW - 1 - order, text: `${order}` })),
      );
      // oxlint-disable-next-line no-await-in-loop -- one store at a time.
      const { source } = await start(store.send);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await drain(source)).toHaveLength(10_000);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect<unknown>(await source.close()).toEqual(end);
    }
  });

  test("ends at 32 MiB of answers", async () => {
    const store = messageStore(everySecond(3_000, { size: 20_000 }));
    const { source } = await start(store.send);
    const { length } = await drain(source);
    expect(length).toBeGreaterThan(1_600);
    expect(length).toBeLessThan(1_800);
    expect<unknown>(await source.close()).toEqual({
      boundApplied: true,
      warnings: [{ message: `The first ${length.toLocaleString("en-US")} ${BOUND}` }],
    });
  });

  test("keeps the written limit, and leaves the place of the tab that shows the text", async () => {
    const store = messageStore(everySecond(300));
    const positions = createPositions();
    const first = await start(store.send, { positions, page: { limit: 51, offset: 0 } });
    await drain(first.source);
    await first.source.close();
    const whole = await start(store.send, { positions, request: { limit: 120 } });
    expect(await drain(whole.source)).toHaveLength(120);
    expect((await whole.source.close())?.boundApplied).toBeUndefined();
    const next = await start(store.send, { positions, page: { limit: 51, offset: 50 } });
    expect(texts(await drain(next.source))[0]).toBe("line 249");
  });

  test("asks for the state of the storage again at its end", async () => {
    const store = messageStore(everySecond(1_500));
    const { source, warnings } = await start(store.send);
    expect([warnings, store.states]).toEqual([undefined, 1]);
    store.storage = RED;
    await drain(source);
    expect(store.states).toBe(2);
    expect(messagesOf((await source.close()) ?? {})).toEqual([expect.stringContaining("its state as red")]);
  });
});

describe("the state of the storage", () => {
  const SAID = expect.stringContaining("The storage behind Graylog reports its state as red");

  test("is asked for once with each page, and red is said on each that it is true of", async () => {
    const store = messageStore(everySecond(300));
    const { said } = await paged(store, 50, {}, (page) => {
      store.storage = page === 1 ? RED : page === 3 ? { status: "green" } : store.storage;
    });
    expect(said).toEqual([[], [], [SAID], [SAID], [], []]);
    expect(store.states).toBe(6);
  });

  test("that is not told is said on the first page alone, and ends no read", async () => {
    const store = messageStore(everySecond(100));
    store.storage = refused(403, "storage");
    const { rows, said } = await paged(store, 40);
    expect([rows.length, said]).toEqual([
      100,
      [[expect.stringContaining("does not tell this sign-in the state of its storage")], [], []],
    ]);
  });
});

describe("a range without a message", () => {
  const NONE = "The server answers no matching message between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.";

  test("is named, and one that was not written is said", async () => {
    const stated = await start(messageStore([]).send);
    expect(messagesOf(stated)).toEqual([NONE]);
    expect(await drain(stated.source)).toEqual([]);
    expect(await stated.source.close()).toEqual({ rowCount: 0 });
    const unstated = await start(messageStore([]).send, { request: { rangeStated: false } });
    expect(messagesOf(unstated)).toEqual([
      "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
    ]);
  });

  test("is not said to be empty while a part of the storage is gone", async () => {
    const store = messageStore([]);
    store.storage = RED;
    const { warnings } = await start(store.send, { request: { query: "timestamp:[a TO b]" } });
    expect(messagesOf({ warnings })).toEqual([expect.stringContaining("state as red")]);
  });

  test("says how a time is written in the query where one stands there", async () => {
    const { warnings } = await start(messageStore([]).send, { request: { query: 'timestamp:["a" TO "b"]' } });
    expect(messagesOf({ warnings })).toEqual([
      NONE,
      'The query\'s own filter on timestamp counts too. Graylog reads a time there as "2026-12-20 23:00:00.000".',
    ]);
  });

  test("is said with the first page alone", async () => {
    const { messages } = await paged(messageStore(everySecond(100)), 30, { request: { rangeStated: false } });
    expect(messages).toHaveLength(1);
  });
});

describe("an answer that is none of Graylog's", () => {
  const message = (timestamp: unknown, more: object = {}) => ({
    index: "graylog_0",
    message: { _id: "a", timestamp, message: "x" },
    ...more,
  });
  const late = message("2026-12-31T22:04:04.999Z");
  const early = message("2026-12-31T22:04:04.998Z");
  test.each<[string, unknown, unknown]>([
    ["no list", "x", 1],
    ["a message before the range", [message("2026-12-31T21:04:04.999Z")], 1],
    ["a message at the end of the range", [message("2026-12-31T22:04:05.000Z")], 1],
    ["a time that is none", [message("yesterday")], 1],
    ["a time that is a number", [message(5)], 1],
    ["a message without an index", [message("2026-12-31T22:04:04.999Z", { index: undefined })], 1],
    ["a message without an id", [{ index: "a", message: { timestamp: "2026-12-31T22:04:04.999Z" } }], 1],
    ["a message that is none", [{ index: "a", message: "x" }], 1],
    ["the older one first", [early, late], 2],
    ["more messages than were asked for", Array(102).fill(late), 200],
    ["none where there are some", [], 5],
    ["more than there are", [late, early], 1],
    ["no number of them", [late], undefined],
  ])("%s is no row", async (_what, messages, total) => {
    const send: Send = async (request) =>
      request.route === "storage"
        ? answered({ status: "green" })
        : answered(searchAnswer(request, { messages, total_results: total }));
    await expect(start(send)).rejects.toMatchObject({
      kind: "connection",
      message: "The answer is not one of Graylog. Check Host, Port and Path prefix.",
    });
  });
});

describe("a close", () => {
  test("before every row was taken keeps the place of the last one that was", async () => {
    const store = messageStore(everySecond(300));
    const positions = createPositions();
    const { source } = await start(store.send, { positions, page: { limit: 501, offset: 0 } });
    const { rows } = await source.next({ ...all, maxRows: 40 });
    expect(await source.close()).toEqual({});
    expect(rows).toHaveLength(40);
    for (const offset of [39, 40]) {
      // oxlint-disable-next-line no-await-in-loop -- one place at a time.
      const next = await start(store.send, { positions, page: { limit: 10, offset } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(texts(await drain(next.source))[0]).toBe(`line ${299 - offset}`);
    }
  });

  test("keeps the place of the last message where the host leaves it to the next page", async () => {
    const store = messageStore(everySecond(4));
    const positions = createPositions();
    const ctx = { deadline: Date.now() + 5_000, signal: new AbortController().signal };
    const page = async (offset: number, maxBytes: number) => {
      const { source } = await start(store.send, { positions, page: { limit: 501, offset } });
      return pumpPage(source, { maxRows: 501, maxBytes, batchMaxBytes: 1_048_576 }, ctx);
    };
    const size = (await page(0, 1_048_576)).bytes;
    const first = await page(0, size - 1);
    expect([texts(first.rows), first.end]).toEqual([["line 3", "line 2", "line 1"], "byte-limit"]);
    const next = await page(3, size - 1);
    expect([texts(next.rows), next.end]).toEqual([["line 0"], "done"]);
  });

  test("ends the request that is out, and waits for it", async () => {
    const store = messageStore(everySecond(300));
    const run = createRuns().start(undefined);
    let over = false;
    const send: Send = (request) =>
      request.route === "storage" || store.searches.length === 0
        ? store.send(request)
        : new Promise((_resolve, reject) => {
            run.signal.addEventListener("abort", () => {
              over = true;
              reject(new Error("aborted"));
            });
          });
    const { source } = await start(send, { run });
    await source.next(all);
    const waiting = source.next(all).catch((error: Error) => error.message);
    await source.close();
    expect(over).toBeTrue();
    expect(await waiting).toBe("aborted");
  });

  test("after a later page failed leaves the page to be asked for again", async () => {
    const store = messageStore(everySecond(300));
    const positions = createPositions();
    const first = await start(store.send, { positions, page: { limit: 51, offset: 0 } });
    await drain(first.source);
    await first.source.close();
    const failing: Send = () => Promise.reject(new Error("broken"));
    await expect(start(failing, { positions, page: { limit: 51, offset: 50 } })).rejects.toThrow("broken");
    const again = await start(store.send, { positions, page: { limit: 51, offset: 50 } });
    expect(texts(await drain(again.source))[0]).toBe("line 249");
  });
});

test("a page behind the last message is empty without a search, and a run from the start drops the place", async () => {
  const store = messageStore(everySecond(30));
  const positions = createPositions();
  const first = await start(store.send, { positions, page: { limit: 30, offset: 0 } });
  await drain(first.source);
  await first.source.close();
  const asked = store.searches.length;
  const next = await start(store.send, { positions, page: { limit: 30, offset: 30 } });
  expect(await drain(next.source)).toEqual([]);
  expect(messagesOf(next)).toEqual([]);
  expect(store.searches).toHaveLength(asked);
  const page = (offset: number, send = store.send) => start(send, { positions, page: { limit: 30, offset } });
  await expect(page(20)).rejects.toMatchObject({ kind: "offset-unsupported" });
  await expect(page(0, () => Promise.reject(new Error("broken")))).rejects.toThrow();
  await expect(page(30)).rejects.toThrow("can no longer");
});

describe("two runs of one text over two ranges", () => {
  const store = messageStore(everySecond(300));
  const SAID = "This page goes on in the newest run of this query, from 2026-12-31T21:04:06Z to 2026-12-31T22:04:06Z.";
  const page = (positions: Positions, later: number, offset: number, statement = "text") =>
    start(store.send, {
      positions,
      statement,
      page: { limit: 51, offset },
      request: { start: REQUEST.start + later * SECOND, end: REQUEST.end + later * SECOND },
    });
  const taken = async (reading: ReturnType<typeof page>) => {
    const { source, warnings = [] } = await reading;
    await drain(source);
    const end = await source.close();
    return messagesOf({ warnings: [...warnings, ...(end?.warnings ?? [])] });
  };

  test("each page behind the first says once in which run it goes on, and a first page does not", async () => {
    const positions = createPositions();
    expect(await taken(page(positions, 0, 0))).toEqual([]);
    expect(await taken(page(positions, 1, 0))).toEqual([]);
    for (const offset of [50, 100]) {
      // oxlint-disable-next-line no-await-in-loop -- one page behind the other.
      expect(await taken(page(positions, 2, offset))).toEqual([expect.stringContaining(SAID)]);
    }
  });

  test("is said too where the first run ends behind the start of the second", async () => {
    const positions = createPositions();
    const first = await page(positions, 1, 0);
    await drain(first.source);
    const second = await page(positions, 0, 0);
    await drain(second.source);
    await second.source.close();
    await first.source.close();
    expect(await taken(page(positions, 2, 50))).toEqual([expect.stringContaining(SAID)]);
  });

  test("is not said of one run, of two over the same range, or of two texts with one query", async () => {
    const positions = createPositions();
    for (const offset of [0, 50, 0, 50, 100]) {
      // oxlint-disable-next-line no-await-in-loop -- one page behind the other.
      expect(await taken(page(positions, 0, offset))).toEqual([]);
    }
    expect(await taken(page(positions, 5, 0, "another"))).toEqual([]);
    expect(await taken(page(positions, 0, 150))).toEqual([]);
  });
});
