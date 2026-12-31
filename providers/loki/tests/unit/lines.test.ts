/** Lines read page by page over a store that answers as Loki does. */
import { describe, expect, test } from "bun:test";
import type { ResultSource } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { type EntryLimit, readLines } from "../../src/lines";
import { createPositions, type Positions } from "../../src/positions";
import type { RequestOf } from "../../src/request";
import { createRuns } from "../../src/runs";
import { type LogStore, logStore, type StoredLine } from "../helpers/log-store";
import { answered } from "../helpers/scripted";

const NOW = 1_798_754_645_000_000_000n;
const SECOND = 1_000_000_000n;
const REQUEST: RequestOf<"lines"> = {
  form: "lines",
  query: '# since=1h\n{app="shop"}',
  start: NOW - 3_600n * SECOND,
  end: NOW,
  direction: "backward",
  rangeStated: true,
};
const all = { maxRows: 100_000, maxBytes: 1_000_000_000, measure: () => 1 };

interface Reading {
  readonly request?: Partial<RequestOf<"lines">>;
  readonly positions?: Positions;
  readonly page?: { readonly limit: number; readonly offset: number } | { readonly unlimited: true };
  readonly entryLimit?: EntryLimit;
  readonly run?: ReturnType<ReturnType<typeof createRuns>["start"]>;
}
const start = (send: Send, { request, positions, page, entryLimit, run }: Reading = {}) =>
  readLines({
    send,
    positions: positions ?? createPositions(),
    entryLimit: entryLimit ?? { most: 5_000 },
    run: run ?? createRuns().start(undefined),
    request: { ...REQUEST, ...request },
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
async function paged(store: LogStore, size: number, reading: Reading = {}, between?: (page: number) => void) {
  const positions = reading.positions ?? createPositions();
  const rows: (readonly unknown[])[] = [];
  const messages: string[] = [];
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
    messages.push(...[...warnings, ...(end?.warnings ?? [])].map(({ message }) => message));
    rows.push(...read.slice(0, size));
    if (read.length <= size) return { rows, messages };
    between?.(page);
  }
}

const texts = (rows: readonly (readonly unknown[])[]) => rows.map(([, line]) => line);
const messagesOf = ({ warnings = [] }: { readonly warnings?: readonly { readonly message: string }[] }) =>
  warnings.map(({ message }) => message);
/** `count` lines, one a second, the last one a second ago. */
const everySecond = (count: number, more: Partial<StoredLine> = {}): StoredLine[] =>
  Array.from({ length: count }, (_, at) => ({ ns: NOW - BigInt(count - at) * SECOND, line: `line ${at}`, ...more }));

/** 1,200 lines of three streams at one nanosecond, with ten before it and ten behind, a millisecond apart. */
const EDGE = NOW - 100n * SECOND + 123_456_789n;
const BURST: readonly StoredLine[] = [
  ...Array.from({ length: 1_200 }, (_, at) => ({
    ns: EDGE,
    line: `burst ${at}`,
    stream: { app: "burst", part: String(at % 3) },
  })),
  ...Array.from({ length: 20 }, (_, at) => {
    const steps = BigInt(at < 10 ? at - 10 : at - 9);
    return { ns: EDGE + steps * 1_000_000n, line: `edge ${steps}`, stream: { app: "burst", part: "edge" } };
  }),
  ...everySecond(600, { stream: { app: "billing" } }),
];

describe.each(["backward", "forward"] as const)("%s", (direction) => {
  test.each([1, 7, 100, 500])("pages of %i show each line once and in order", async (size) => {
    const lines = size === 1 ? BURST.slice(1_150, 1_230) : BURST;
    const { rows, messages } = await paged(logStore(lines), size, { request: { direction } });
    expect(rows).toHaveLength(lines.length);
    expect(new Set(texts(rows)).size).toBe(lines.length);
    const times = rows.map(([time]) => String(time));
    expect(times).toEqual(direction === "forward" ? times.toSorted() : times.toSorted().toReversed());
    expect(messages).toEqual([]);
  });

  test("lines that are the same in every part are as many as they are", async () => {
    const same = Array.from({ length: 250 }, () => ({ ns: EDGE, line: "x" }));
    const { rows } = await paged(logStore([...same, ...everySecond(5)]), 20, { request: { direction } });
    expect(texts(rows).filter((line) => line === "x")).toHaveLength(250);
    expect(rows).toHaveLength(255);
  });
});

test("the newest line comes first, with its labels behind its text", async () => {
  const store = logStore([
    { ns: NOW - 2n, line: "a", stream: { app: "shop", env: "prod" } },
    { ns: NOW - 1n, line: "b", stream: { app: "shop" }, metadata: { trace: "t" }, parsed: { ms: "5", level: "info" } },
  ]);
  const { source, pageApplied } = await start(store.send);
  expect(source.columns.map(({ name }) => name)).toEqual(["time", "line", "app", "trace", "level", "ms", "env"]);
  expect(await drain(source)).toEqual([
    ["2026-12-31T22:04:04.999999999Z", "b", "shop", "t", "info", "5", undefined],
    ["2026-12-31T22:04:04.999999998Z", "a", "shop", undefined, undefined, undefined, "prod"],
  ]);
  expect(source.sparseRows).toBeTrue();
  expect(pageApplied).toBeFalse();
  expect(await source.close()).toEqual({ rowCount: 2 });
});

describe("what is asked for", () => {
  test("a hundred lines and one, then as many as fit, and nothing before a pull needs it", async () => {
    const store = logStore(everySecond(3_000));
    const { source } = await start(store.send);
    expect(store.requests).toEqual([
      {
        route: "queryRange",
        params: {
          query: REQUEST.query,
          start: String(REQUEST.start),
          end: String(REQUEST.end),
          limit: "101",
          direction: "backward",
        },
      },
    ]);
    expect(await drain(source)).toHaveLength(3_000);
    expect(store.limits()).toEqual([101, 1_002, 1_002, 1_002]);
    expect(await source.close()).toEqual({ rowCount: 3_000 });
  });

  test("a page asks for its own rows, and the range stays the first page's", async () => {
    const store = logStore(everySecond(1_000));
    const positions = createPositions();
    await paged(store, 300, { positions }, () => {
      // Lines that came in the meantime, in front of the place the read stands at.
      store.lines.push({ ns: NOW - 1n, line: "late" }, { ns: NOW + 5n, line: "later" });
    });
    expect(store.requests.every(({ params }) => params?.start === String(REQUEST.start))).toBeTrue();
    expect(store.limits().slice(0, 2)).toEqual([101, 203]);
    const { rows } = await paged(store, 300, { positions });
    expect(texts(rows)).toContain("late");
    expect(texts(rows)).not.toContain("later");
  });

  test("a line that comes to the nanosecond a page stands at is read by the next", async () => {
    const store = logStore(everySecond(100));
    const { rows } = await paged(store, 30, {}, (page) => {
      if (page === 0) store.lines.push({ ns: NOW - 30n * SECOND, line: "late at the edge" });
    });
    expect(texts(rows).filter((line) => line === "late at the edge")).toHaveLength(1);
    expect(new Set(texts(rows)).size).toBe(101);
  });
});

describe("the limit that is written", () => {
  const cut = (limit: number) =>
    `The first ${limit} lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.`;

  test.each([
    [50, 50, []],
    [51, 50, [cut(50)]],
    [250, 250, []],
    [251, 250, [cut(250)]],
  ])("over %i lines, %i shown", async (stored, limit, messages) => {
    const { rows, messages: said } = await paged(logStore(everySecond(stored)), 500, { request: { limit } });
    expect([rows.length, said]).toEqual([limit, messages]);
    const paging = await paged(logStore(everySecond(stored)), 30, { request: { limit } });
    expect([paging.rows.length, [...new Set(paging.messages)]]).toEqual([limit, messages]);
  });

  test("is known to be cut with the answer where it is known then", async () => {
    const { warnings } = await start(logStore(everySecond(60)).send, { request: { limit: 50 } });
    expect(messagesOf({ warnings })).toEqual([cut(50)]);
  });

  test("asks once more where the server's limit left no room for the line behind it", async () => {
    for (const [stored, messages] of [
      [10, []],
      [11, [cut(10)]],
    ] as const) {
      const store = logStore(everySecond(stored), { entries: 10 });
      // oxlint-disable-next-line no-await-in-loop -- one store at a time.
      const read = await paged(store, 500, { request: { limit: 10 }, entryLimit: { most: 10 } });
      expect([read.rows.length, read.messages, store.limits()]).toEqual([10, [...messages], [10, 2]]);
    }
  });
});

describe("the server's own limit of entries", () => {
  test.each(["backward", "forward"] as const)("filled by the written limit at one nanosecond, read %s", async (direction) => {
    const store = logStore(
      Array.from({ length: 11 }, (_, at) => ({ ns: EDGE, line: String(at) })),
      { entries: 10 },
    );
    const { rows, messages } = await paged(store, 500, { request: { limit: 10, direction }, entryLimit: { most: 10 } });
    expect(rows).toHaveLength(10);
    expect(messages).toEqual([expect.stringContaining("or more stand at 2026-12-31T22:02:25.123456789Z")]);
  });

  test("is read from its refusal, once, and kept", async () => {
    const store = logStore(everySecond(500), { entries: 90 });
    const entryLimit = { most: 5_000 };
    const { source } = await start(store.send, { entryLimit });
    expect(await drain(source)).toHaveLength(500);
    expect(entryLimit.most).toBe(90);
    expect(store.limits().slice(0, 3)).toEqual([101, 90, 90]);
  });

  test("is no reason to ask again where it is no lower number", async () => {
    for (const most of [0, 101, 5_000, 2_000_000]) {
      let asked = 0;
      const send: Send = async (request) => {
        asked += 1;
        const { refused } = await import("../helpers/scripted");
        throw refused(400, request.route, `max entries limit per query exceeded, limit > max_entries_limit_per_query (101 > ${most})`);
      };
      // oxlint-disable-next-line no-await-in-loop -- one number at a time.
      await expect(start(send)).rejects.toThrow("max entries limit per query exceeded");
      expect(asked).toBe(1);
    }
  });

  test("a nanosecond that fills an answer is told of once, and the read goes on behind it", async () => {
    for (const direction of ["backward", "forward"] as const) {
      const store = logStore(BURST, { entries: 200 });
      // oxlint-disable-next-line no-await-in-loop -- one direction at a time.
      const { rows, messages } = await paged(store, 100, { request: { direction }, entryLimit: { most: 200 } });
      expect(texts(rows).filter((line) => String(line).startsWith("burst"))).toHaveLength(200);
      expect(texts(rows).filter((line) => String(line).startsWith("edge"))).toHaveLength(20);
      expect(texts(rows).filter((line) => String(line).startsWith("line"))).toHaveLength(600);
      expect(messages).toEqual([
        "The server brings at most 200 lines at once, and as many or more stand at 2026-12-31T22:02:25.123456789Z, so some of them may be missing here. Narrow the query to see them.",
      ]);
    }
  });

  test("of one line reads line by line", async () => {
    const store = logStore(everySecond(5), { entries: 1 });
    const { rows, messages } = await paged(store, 100, { entryLimit: { most: 1 } });
    expect(rows).toHaveLength(5);
    expect(messages).toHaveLength(5);
  });
});

describe("a part that is too large", () => {
  test("is asked for again with a quarter of the lines, down to one", async () => {
    const store = logStore(everySecond(40, { line: "x".repeat(1_000) }), { characters: 6_000 });
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(40);
    expect(store.limits().slice(0, 3)).toEqual([101, 25, 6]);
    const single = logStore(everySecond(3, { line: "x".repeat(1_000) }), { characters: 1_000 });
    // Two different lines a second apart: the one seen at the edge comes along with the next.
    await expect(drain((await start(single.send)).source)).rejects.toThrow("ResourceExhausted");
    expect(single.limits().slice(0, 4)).toEqual([101, 25, 6, 1]);
  });

  test("is sized by the answer before it", async () => {
    const store = logStore(everySecond(400, { line: "x".repeat(20_000) }));
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(400);
    const [, second = 0] = store.limits();
    expect(second).toBeGreaterThan(80);
    expect(second).toBeLessThan(110);
  });
});

describe("a range without a line", () => {
  test("is named, and one that was not written is said", async () => {
    const stated = await start(logStore([]).send);
    expect(messagesOf(stated)).toEqual(["No line matches between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z."]);
    expect(await drain(stated.source)).toEqual([]);
    expect(await stated.source.close()).toEqual({ rowCount: 0 });
    const unstated = await start(logStore([]).send, { request: { rangeStated: false } });
    expect(messagesOf(unstated)).toEqual([
      "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
    ]);
  });

  test("is said with the first page alone", async () => {
    const { messages } = await paged(logStore(everySecond(100)), 30, { request: { rangeStated: false } });
    expect(messages).toHaveLength(1);
  });
});

describe("an answer that is none of Loki's", () => {
  const stream = (...values: unknown[]) => ({ resultType: "streams", result: [{ stream: { app: "a" }, values }] });
  const inside = String(NOW - 1n);
  test.each<[string, unknown]>([
    ["nothing", undefined],
    ["a matrix", { resultType: "matrix", result: [] }],
    ["a line before the range", stream([String(REQUEST.start - 1n), "x"])],
    ["a line at the end of the range", stream([String(NOW), "x"])],
    ["a time that is none", stream(["1e18", "x"])],
    ["a time that is a number", stream([1, "x"])],
    ["a line that is none", stream([inside, 5])],
    ["a value that is none", stream("x")],
    ["a label that is no text", stream([inside, "x", { parsed: { a: 1 } }])],
    ["labels that are none", stream([inside, "x", { structuredMetadata: "a" }])],
    ["more lines than were asked for", stream(...Array(102).fill([inside, "x"]))],
  ])("%s is no row", async (_what, data) => {
    await expect(start(async () => answered(data))).rejects.toMatchObject({
      kind: "connection",
      message: "The answer is not one of Loki. Check Host, Port and Path prefix.",
    });
  });

  test("labels that come in one group, as behind a gateway that takes the header out, are shown", async () => {
    const { source } = await start(async () => answered(stream([inside, "x"])));
    expect(await drain(source)).toEqual([["2026-12-31T22:04:04.999999999Z", "x", "a"]]);
  });
});

test("the server's own words are handed on, once", async () => {
  const store = logStore(everySecond(250));
  const send: Send = async (request) => ({ ...(await store.send(request)), warnings: ["one part did not answer"] });
  const { source, warnings } = await start(send);
  await drain(source);
  expect(messagesOf({ warnings })).toEqual(["one part did not answer"]);
  expect(await source.close()).toEqual({ rowCount: 250 });
});

describe("a close", () => {
  test("before every row was taken keeps the place of the last one that was", async () => {
    const store = logStore(everySecond(300));
    const positions = createPositions();
    const page = { limit: 501, offset: 0 };
    const { source } = await start(store.send, { positions, page });
    const { rows } = await source.next({ ...all, maxRows: 40 });
    expect(await source.close()).toEqual({});
    for (const offset of [39, 40]) {
      // oxlint-disable-next-line no-await-in-loop -- one place at a time.
      const next = await start(store.send, { positions, page: { limit: 10, offset } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(texts(await drain(next.source))[0]).toBe(`line ${299 - offset}`);
      expect(rows).toHaveLength(40);
    }
  });

  test("ends the request that is out, and waits for it", async () => {
    const store = logStore(everySecond(300));
    const run = createRuns().start(undefined);
    let over = false;
    const send: Send = (request) =>
      store.requests.length === 0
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
    const store = logStore(everySecond(300));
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

test("a page behind the last line is empty without a request, and a run from the start drops the place", async () => {
  const store = logStore(everySecond(30));
  const positions = createPositions();
  const first = await start(store.send, { positions, page: { limit: 30, offset: 0 } });
  await drain(first.source);
  await first.source.close();
  const asked = store.requests.length;
  const next = await start(store.send, { positions, page: { limit: 30, offset: 30 } });
  expect(await drain(next.source)).toEqual([]);
  expect(messagesOf(next)).toEqual([]);
  expect(store.requests).toHaveLength(asked);
  await expect(start(store.send, { positions, page: { limit: 30, offset: 20 } })).rejects.toMatchObject({
    kind: "offset-unsupported",
  });
  await expect(start(() => Promise.reject(new Error("broken")), { positions, page: { limit: 30, offset: 0 } })).rejects.toThrow();
  await expect(start(store.send, { positions, page: { limit: 30, offset: 30 } })).rejects.toThrow("can no longer");
});
