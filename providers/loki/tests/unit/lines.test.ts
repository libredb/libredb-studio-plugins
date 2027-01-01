/** Lines read page by page over a store that answers as Loki does. */
import { describe, expect, spyOn, test } from "bun:test";
import { pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { type EntryLimit, readLines } from "../../src/lines";
import { createPositions, type Positions } from "../../src/positions";
import type { RequestOf } from "../../src/request";
import { createRuns } from "../../src/runs";
import { type LogStore, logStore, type StoredLine } from "../helpers/log-store";
import { answered } from "../helpers/scripted";

const NOW = BigInt("1798754645000000000");
const SECOND = BigInt(1_000_000_000);
const REQUEST: RequestOf<"lines"> = {
  form: "lines",
  query: '# since=1h\n{app="shop"}',
  start: NOW - BigInt(3_600) * SECOND,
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
  readonly asksTwice?: boolean;
  readonly run?: ReturnType<ReturnType<typeof createRuns>["start"]>;
}
const start = (send: Send, { request, positions, page, entryLimit, asksTwice = false, run }: Reading = {}) =>
  readLines({
    send,
    positions: positions ?? createPositions(),
    entryLimit: entryLimit ?? { most: 5_000 },
    asksTwice,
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
const EDGE = NOW - BigInt(100) * SECOND + BigInt(123_456_789);
const BURST: readonly StoredLine[] = [
  ...Array.from({ length: 1_200 }, (_, at) => ({
    ns: EDGE,
    line: `burst ${at}`,
    stream: { app: "burst", part: String(at % 3) },
  })),
  ...Array.from({ length: 20 }, (_, at) => {
    const steps = BigInt(at < 10 ? at - 10 : at - 9);
    return { ns: EDGE + steps * BigInt(1_000_000), line: `edge ${steps}`, stream: { app: "burst", part: "edge" } };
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
    { ns: NOW - BigInt(2), line: "a", stream: { app: "shop", env: "prod" } },
    { ns: NOW - BigInt(1), line: "b", stream: { app: "shop", trace: "t", ms: "5", level: "info" } },
  ]);
  const { source, pageApplied } = await start(store.send);
  expect(source.columns.map(({ name }) => name)).toEqual(["time", "line", "app", "level", "ms", "trace", "env"]);
  expect(await drain(source)).toEqual([
    ["2026-12-31T22:04:04.999999999Z", "b", "shop", "info", "5", "t", undefined],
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
          start: String(REQUEST.start - BigInt(1)),
          end: String(REQUEST.end),
          limit: "101",
          direction: "backward",
        },
      },
    ]);
    expect(await drain(source)).toHaveLength(3_000);
    expect(store.limits()).toEqual([101, 1_001, 1_001, 1_001]);
    expect(await source.close()).toEqual({ rowCount: 3_000 });
  });

  test("a whole read goes on with small parts where the server leaves a wide one without an answer", async () => {
    const lines = everySecond(1_000).map((each, at) =>
      at < 700 ? { ...each, line: `${at} ${"x".repeat(15_000)}` } : each,
    );
    const store = logStore(lines, { characters: 4 * 1_048_576 });
    const times: (number | undefined)[] = [];
    const send: Send = (request, atMostMs) => {
      times.push(atMostMs);
      return store.send(request);
    };
    const { source } = await start(send);
    expect(new Set(texts(await drain(source))).size).toBe(1_000);
    expect(times.slice(0, 2)).toEqual([undefined, 10_000]);
    expect(Math.max(...store.limits().slice(2))).toBe(128);
  });

  test("the small part after a wide one counts the lines that are read again", async () => {
    // Fifty short lines to a second, two seconds of them, and then lines of which 128 are answered and 177 are not.
    const lines = everySecond(400).map((each, at) =>
      at < 300 ? { ...each, line: `${at} ${"x".repeat(40_000)}` } : { ...each, ns: NOW - BigInt(at < 350 ? 2 : 1) },
    );
    const store = logStore(lines, { characters: 4 * 1_048_576 });
    const { source } = await start(store.send);
    expect(new Set(texts(await drain(source))).size).toBe(400);
    expect(store.limits().slice(0, 3)).toEqual([101, 1_001, 128]);
  });

  test("a wide part gets three times what the answer before it took, where the query is slow", async () => {
    const store = logStore(everySecond(3_000));
    const times: (number | undefined)[] = [];
    let clock = Number(NOW / BigInt(1_000_000));
    const now = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { source } = await start((request, atMostMs) => {
        times.push(atMostMs);
        clock += 12_000;
        return store.send(request);
      });
      expect(await drain(source)).toHaveLength(3_000);
    } finally {
      now.mockRestore();
    }
    expect(times).toEqual([undefined, 36_000, 36_000, 36_000]);
  });

  test("a page asks for its own rows, and the range stays the first page's", async () => {
    const store = logStore(everySecond(1_000));
    const positions = createPositions();
    await paged(store, 300, { positions }, () => {
      // Lines that came in the meantime, in front of the place the read stands at.
      store.lines.push({ ns: NOW - BigInt(1), line: "late" }, { ns: NOW + BigInt(5), line: "later" });
    });
    expect(store.requests.every(({ params }) => params?.start === String(REQUEST.start - BigInt(1)))).toBeTrue();
    expect(store.limits().slice(0, 3)).toEqual([101, 128, 77]);
    const { rows } = await paged(store, 300, { positions });
    expect(texts(rows)).toContain("late");
    expect(texts(rows)).not.toContain("later");
  });

  test("a line that comes to the nanosecond a page stands at is read by the next", async () => {
    const store = logStore(everySecond(100));
    const { rows } = await paged(store, 30, {}, (page) => {
      if (page === 0) store.lines.push({ ns: NOW - BigInt(30) * SECOND, line: "late at the edge" });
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
  test.each(["backward", "forward"] as const)(
    "filled by the written limit at one nanosecond, read %s",
    async (direction) => {
      const store = logStore(
        Array.from({ length: 11 }, (_, at) => ({ ns: EDGE, line: String(at) })),
        { entries: 10 },
      );
      const { rows, messages } = await paged(store, 500, {
        request: { limit: 10, direction },
        entryLimit: { most: 10 },
      });
      expect(rows).toHaveLength(10);
      expect(messages).toEqual([expect.stringContaining("or more stand at 2026-12-31T22:02:25.123456789Z")]);
    },
  );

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
        throw refused(
          400,
          request.route,
          `max entries limit per query exceeded, limit > max_entries_limit_per_query (101 > ${most})`,
        );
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
        "One request asks for at most 200 lines, and as many or more stand at 2026-12-31T22:02:25.123456789Z, so some of them may be missing here. Narrow the query to see them.",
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
  test.each(["backward", "forward"] as const)(
    "holds no more than can be refused: long lines behind short ones, %s",
    async (direction) => {
      const lines = everySecond(950).map((each, at) =>
        at < 200 || at >= 800 ? each : { ...each, line: `${each.line} ${"x".repeat(15_000)}` },
      );
      const store = logStore(lines, { characters: 4 * 1_048_576 });
      const { rows } = await paged(store, 500, { request: { direction } });
      expect(new Set(texts(rows)).size).toBe(950);
      expect(Math.max(...store.limits())).toBe(128);
    },
  );

  test.each([
    [130, 28_000],
    [180, 20_000],
  ])("counts the lines that are read again: %i of %i characters at one nanosecond", async (crowd, size) => {
    const long = (at: number, ns: bigint) => ({ ns, line: `long ${at} ${"x".repeat(size)}` });
    const edge = NOW - BigInt(1_000) * SECOND;
    const lines = [
      ...everySecond(50),
      ...Array.from({ length: crowd }, (_, at) => long(at, edge)),
      ...Array.from({ length: 200 }, (_, at) => long(crowd + at, edge - BigInt(at + 1) * SECOND)),
    ];
    const { rows } = await paged(logStore(lines, { characters: 4 * 1_048_576 }), 100);
    expect([new Set(texts(rows)).size, rows.length]).toEqual([lines.length, lines.length]);
  });

  test("is asked for again with a tenth of the lines, down to one", async () => {
    const store = logStore(everySecond(40, { line: "x".repeat(1_000) }), { characters: 12_000 });
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(40);
    expect(store.limits().slice(0, 2)).toEqual([101, 10]);
    const single = logStore(everySecond(3, { line: "x".repeat(1_000) }), { characters: 1_000 });
    // Two different lines a second apart: the one seen at the edge comes along with the next.
    await expect(drain((await start(single.send)).source)).rejects.toThrow("ResourceExhausted");
    expect(single.limits().slice(0, 3)).toEqual([101, 10, 1]);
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
    expect(messagesOf(stated)).toEqual([
      "The server answers no matching line between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.",
    ]);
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
  const inside = String(NOW - BigInt(1));
  test.each<[string, unknown]>([
    ["nothing", undefined],
    ["a matrix", { resultType: "matrix", result: [] }],
    ["a line before the range", stream([String(REQUEST.start - BigInt(2)), "x"])],
    ["a line at the end of the range", stream([String(NOW), "x"])],
    ["a time that is none", stream(["1e18", "x"])],
    ["a time that is a number", stream([1, "x"])],
    ["a line that is none", stream([inside, 5])],
    ["a value that is none", stream("x")],
    ["a label that is no text", { resultType: "streams", result: [{ stream: { a: 1 }, values: [[inside, "x"]] }] }],
    ["labels that are none", { resultType: "streams", result: [{ values: [[inside, "x"]] }] }],
    ["more lines than were asked for", stream(...Array(102).fill([inside, "x"]))],
  ])("%s is no row", async (_what, data) => {
    await expect(start(async () => answered(data))).rejects.toMatchObject({
      kind: "connection",
      message: "The answer is not one of Loki. Check Host, Port and Path prefix.",
    });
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

  test("keeps the place of the last line where the host leaves it to the next page", async () => {
    const store = logStore(everySecond(4));
    const positions = createPositions();
    const ctx = { deadline: Date.now() + 5_000, signal: new AbortController().signal };
    const page = async (offset: number, maxBytes: number) => {
      const { source } = await start(store.send, { positions, page: { limit: 501, offset } });
      return pumpPage(source, { maxRows: 501, maxBytes, batchMaxBytes: 1_048_576 }, ctx);
    };
    const size = (await page(0, 1_048_576)).bytes;
    expect(() => positions.find(REQUEST.query, 3)).toThrow("can no longer be continued");
    const first = await page(0, size - 1);
    expect([texts(first.rows), first.end]).toEqual([["line 3", "line 2", "line 1"], "byte-limit"]);
    const next = await page(3, size - 1);
    expect([texts(next.rows), next.end]).toEqual([["line 0"], "done"]);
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
  await expect(
    start(() => Promise.reject(new Error("broken")), { positions, page: { limit: 30, offset: 0 } }),
  ).rejects.toThrow();
  await expect(start(store.send, { positions, page: { limit: 30, offset: 30 } })).rejects.toThrow("can no longer");
});

describe.each(["backward", "forward"] as const)("a window that begins at a whole millisecond, %s", (direction) => {
  const LAST = NOW - SECOND;
  const ends = (count: number, ns = LAST): StoredLine[] =>
    Array.from({ length: count }, (_, at) => ({ ns, line: `end ${ns} ${at}`, stream: { app: "end" } }));

  test.each([1, 4, 21, 22, 26])("is read with the lines of its first nanosecond, %i to a page", async (size) => {
    const lines = [...everySecond(21).slice(0, 20), ...ends(6)];
    const { rows, messages } = await paged(logStore(lines, { endsOpen: true }), size, { request: { direction } });
    expect([new Set(texts(rows)).size, rows.length, messages]).toEqual([26, 26, []]);
  });

  test("is read from the time of a line, that line included", async () => {
    const store = logStore(ends(6), { endsOpen: true });
    const { source, warnings } = await start(store.send, { request: { direction, start: LAST } });
    expect([(await drain(source)).length, warnings]).toEqual([6, undefined]);
  });

  test.each([5, 300, 5_200])("shows none of the %i lines that stand before it", async (before) => {
    for (const { asksTwice, ...limits } of [
      { asksTwice: false, endsOpen: true },
      { asksTwice: true, sparse: true },
      { asksTwice: true, sparse: true, endsOpen: true },
    ]) {
      const lines = [...ends(before, LAST - BigInt(1)), ...ends(40), { ns: LAST + BigInt(5), line: "behind" }];
      const store = logStore(lines, limits);
      for (const size of [7, 500]) {
        // oxlint-disable-next-line no-await-in-loop -- one read at a time.
        const { rows, messages } = await paged(store, size, { request: { direction, start: LAST }, asksTwice });
        expect([new Set(texts(rows)).size, rows.length, messages]).toEqual([41, 41, []]);
      }
    }
  });
});

describe.each(["backward", "forward"] as const)("a full answer of several streams, %s", (direction) => {
  const streams = [{ app: "few" }, { app: "many" }, { app: "more" }];
  /** Lines over the edge of an hour, two to a time. */
  const HOUR: readonly StoredLine[] = Array.from({ length: 1_200 }, (_, at) => ({
    ns: NOW - BigInt(Math.ceil((1_200 - at) / 2) * 5) * SECOND,
    line: `line ${at}`,
    stream: streams[at % 10 === 0 ? 0 : 1 + (at % 2)]!,
  }));
  const inOrder = (rows: readonly (readonly unknown[])[]) => {
    const times = rows.map(([time]) => String(time));
    expect(times).toEqual(direction === "forward" ? times.toSorted() : times.toSorted().toReversed());
  };

  test.each([1, 50, 500, 1_200])("is asked for again up to its last line, %i to a page", async (size) => {
    const store = logStore(HOUR, { sparse: true });
    const { rows, messages } = await paged(store, size, { request: { direction }, asksTwice: true });
    expect([new Set(texts(rows)).size, rows.length, messages]).toEqual([1_200, 1_200, []]);
    inOrder(rows);
  });

  test("is asked for again with room for twice the lines, and where that is full, up to its last line", async () => {
    const store = logStore(HOUR, { sparse: true });
    const { source } = await start(store.send, { request: { direction }, asksTwice: true });
    expect(store.limits()).toEqual([101, 202]);
    await source.close();
    const capped = logStore(HOUR, { sparse: true, entries: 60 });
    const read = await paged(capped, 500, { request: { direction }, asksTwice: true, entryLimit: { most: 60 } });
    expect([new Set(texts(read.rows)).size, read.rows.length, read.messages]).toEqual([1_200, 1_200, []]);
    const ends = capped.requests.map(({ params }) => params?.[direction === "forward" ? "end" : "start"]);
    expect(new Set(ends.slice(0, 3)).size).toBe(3);
  });

  test("goes on behind a part in which every line was read before", async () => {
    const edge = NOW - BigInt(500) * SECOND;
    const first = Array.from({ length: 40 }, (_, at) => ({ ns: edge, line: `edge ${at}`, stream: streams[at % 3]! }));
    const sign = direction === "forward" ? BigInt(1) : -BigInt(1);
    const rest = Array.from({ length: 300 }, (_, at) => ({
      ns: edge + BigInt(at + 1) * sign * SECOND,
      line: `rest ${at}`,
      stream: streams[at % 3]!,
    }));
    const store = logStore([...first, ...rest], { sparse: true });
    const { rows, messages } = await paged(store, 40, { request: { direction }, asksTwice: true });
    expect([new Set(texts(rows)).size, rows.length, messages]).toEqual([340, 340, []]);
  });

  test("says where one nanosecond alone fills the answers", async () => {
    const edge = NOW - BigInt(500) * SECOND;
    const crowd = Array.from({ length: 90 }, (_, at) => ({ ns: edge, line: `edge ${at}`, stream: streams[at % 3]! }));
    const others = HOUR.filter(({ ns }) => ns !== edge);
    const store = logStore([...others, ...crowd], { sparse: true, entries: 50 });
    const { rows, messages } = await paged(store, 500, {
      request: { direction },
      asksTwice: true,
      entryLimit: { most: 50 },
    });
    expect(texts(rows).filter((line) => String(line).startsWith("line"))).toHaveLength(others.length);
    expect(texts(rows).filter((line) => String(line).startsWith("edge"))).toHaveLength(50);
    expect(messages).toEqual([expect.stringContaining("One request asks for at most 50 lines, and as many or more")]);
  });

  test("is asked for once where the server needs no second request, and where one stream is all", async () => {
    const whole = logStore(HOUR);
    await paged(whole, 500, { request: { direction } });
    const windows = (store: LogStore) => store.requests.map(({ params }) => `${params?.start} ${params?.end}`);
    expect(new Set(windows(whole)).size).toBe(whole.requests.length);
    const single = HOUR.map((each) => ({ ...each, stream: streams[1]! }));
    const [once, twice] = [logStore(single), logStore(single)];
    await paged(once, 500, { request: { direction } });
    await paged(twice, 500, { request: { direction }, asksTwice: true });
    expect(twice.requests).toEqual(once.requests);
  });

  test("tells that more match than the written limit without a request of its own", async () => {
    const store = logStore(HOUR, { sparse: true });
    const reading = { request: { direction, limit: 20 }, asksTwice: true };
    const { rows, messages } = await paged(store, 500, reading);
    expect([rows.length, messages.length, store.requests.length]).toEqual([20, 1, 2]);
    const all20 = logStore(HOUR.slice(0, 20), { sparse: true });
    expect((await paged(all20, 500, reading)).messages).toEqual([]);
  });
});

test("a part that was too large keeps the parts behind it small for the rest of the page", async () => {
  const lines = everySecond(600).map((each, at) =>
    at >= 200 && at < 230 ? { ...each, line: "x".repeat(150_000) } : each,
  );
  for (const direction of ["backward", "forward"] as const) {
    const store = logStore(lines, { characters: 4_000_000 });
    let refusals = 0;
    const send: Send = (request) =>
      store.send(request).catch((error: unknown) => {
        refusals += 1;
        throw error;
      });
    // oxlint-disable-next-line no-await-in-loop -- one direction at a time.
    const { source } = await start(send, { page: { limit: 501, offset: 0 }, request: { direction } });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await drain(source)).toHaveLength(501);
    expect(refusals).toBe(1);
    expect(store.requests.length).toBeLessThan(60);
  }
});

describe("two runs of one text over two ranges", () => {
  const store = logStore(everySecond(300));
  const SAID = "This page goes on in the newest run of this query, from 2026-12-31T21:04:06Z to 2026-12-31T22:04:06Z.";
  const page = (positions: Positions, later: number, offset: number) => {
    const by = BigInt(later) * SECOND;
    return start(store.send, {
      positions,
      page: { limit: 51, offset },
      request: { start: REQUEST.start + by, end: REQUEST.end + by },
    });
  };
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

  test("is not said of one run, or of two over the same range", async () => {
    const positions = createPositions();
    for (const offset of [0, 50, 0, 50, 100]) {
      // oxlint-disable-next-line no-await-in-loop -- one page behind the other.
      expect(await taken(page(positions, 0, offset))).toEqual([]);
    }
  });
});

test("that more match than the limit is said once where the last page begins with the last row of the one before", async () => {
  const { rows, messages } = await paged(logStore(everySecond(80)), 50, { request: { limit: 51 } });
  expect([rows.length, messages.length]).toEqual([51, 1]);
  const single = await paged(logStore(everySecond(80)), 20, { request: { limit: 50 } });
  expect([single.rows.length, single.messages.length]).toEqual([50, 1]);
});

test("no time of fewer than eleven digits is sent", async () => {
  const first = BigInt(10_000_000_000);
  const store = logStore([{ ns: first, line: "early" }]);
  const { source } = await start(store.send, { request: { start: first, end: first + SECOND } });
  expect(await drain(source)).toHaveLength(1);
  expect(store.requests[0]?.params).toMatchObject({ start: "10000000000", end: "11000000000" });
});

test.each(["backward", "forward"] as const)(
  "a nanosecond that lines of several streams share is read to its end where others stand right before it, %s",
  async (direction) => {
    const edge = NOW - SECOND;
    const streams = [{ app: "few" }, { app: "many" }, { app: "more" }];
    const lines = Array.from({ length: 400 }, (_, at) => ({
      ns: at < 30 ? edge - BigInt(1) : edge,
      line: `line ${at}`,
      stream: streams[at % 3]!,
    }));
    for (const size of [20, 500]) {
      const store = logStore(lines, { sparse: true });
      // oxlint-disable-next-line no-await-in-loop -- one read at a time.
      const { rows, messages } = await paged(store, size, {
        request: { direction, start: edge },
        asksTwice: true,
      });
      expect([new Set(texts(rows)).size, rows.length, messages]).toEqual([370, 370, []]);
    }
  },
);

test("the lines of a whole millisecond are read where others stand one nanosecond before it", async () => {
  // Asked for from that millisecond on, the server leaves out those of them that are the last of their stream.
  const edge = NOW - SECOND;
  const lines = [
    { ns: edge - BigInt(1), line: "before, shop", stream: { app: "shop" } },
    { ns: edge, line: "at, first", stream: { app: "shop" } },
    { ns: edge, line: "at, second", stream: { app: "shop" } },
    { ns: edge - BigInt(1), line: "before, billing", stream: { app: "billing" } },
  ];
  const store = logStore(lines, { sparse: true, endsOpen: true });
  const { rows } = await paged(store, 2, { request: { direction: "forward" }, asksTwice: true });
  expect(texts(rows).toSorted()).toEqual(lines.map(({ line }) => line).toSorted());
});
