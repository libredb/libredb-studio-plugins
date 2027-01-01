/** Lines read page by page over a store that answers as VictoriaLogs does. */
import { describe, expect, test } from "bun:test";
import { pumpPage, type ResultSource } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { readLines } from "../../src/lines";
import { createPositions, type Positions } from "../../src/positions";
import { type Range, readRequest, type RequestOf } from "../../src/request";
import { createRuns } from "../../src/runs";
import { isoNanos } from "../../src/times";
import { askedOf, INNER, type LogStore, logStore, randomOf, type StoredLine } from "../helpers/log-store";
import { answered, answeredLines } from "../helpers/scripted";

const NOW = BigInt("1798754645000000000");
const SECOND = BigInt(1_000_000_000);
const HOUR: Range = { start: NOW - BigInt(3_600) * SECOND, end: NOW };
const REQUEST = readRequest('# since=1h\n{app="shop"}', NOW) as RequestOf<"lines">;
const all = { maxRows: 100_000, maxBytes: 1_000_000_000, measure: () => 1 };
const DIRECTIONS = ["backward", "forward"] as const;

interface Reading {
  readonly request?: Partial<RequestOf<"lines">>;
  readonly positions?: Positions;
  readonly page?: { readonly limit: number; readonly offset: number } | { readonly unlimited: true };
  readonly sortsByStream?: boolean;
  readonly run?: ReturnType<ReturnType<typeof createRuns>["start"]>;
}
const start = (send: Send, { request, positions, page, sortsByStream = false, run }: Reading = {}) =>
  readLines({
    send,
    sortsByStream,
    positions: positions ?? createPositions(),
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
async function paged(
  store: Pick<LogStore, "send">,
  size: number,
  reading: Reading = {},
  between?: (page: number) => void,
) {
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
    fields: { _stream: `{part="${at % 3}"}` },
  })),
  ...Array.from({ length: 20 }, (_, at) => {
    const steps = BigInt(at < 10 ? at - 10 : at - 9);
    return { ns: EDGE + steps * BigInt(1_000_000), line: `edge ${steps}` };
  }),
  ...everySecond(600),
];

/** Each time as it is read: none stands before the one in front of it. */
function expectOrder(rows: readonly (readonly unknown[])[], direction: (typeof DIRECTIONS)[number]): void {
  const times = rows.map(([time]) => String(time));
  expect(times).toEqual(direction === "forward" ? times.toSorted() : times.toSorted().toReversed());
}

describe.each(DIRECTIONS)("%s", (direction) => {
  test.each([1, 7, 100, 500])("pages of %i show each line once and in order", async (size) => {
    const lines = size === 1 ? BURST.slice(1_150, 1_230) : BURST;
    const { rows, messages } = await paged(logStore(lines), size, { request: { direction } });
    expect([rows.length, new Set(texts(rows)).size, messages]).toEqual([lines.length, lines.length, []]);
    expectOrder(rows, direction);
  });

  test("lines that are the same in every part are as many as they are", async () => {
    const same = Array.from({ length: 250 }, () => ({ ns: EDGE, line: "x" }));
    const { rows } = await paged(logStore([...same, ...everySecond(5)]), 20, { request: { direction } });
    expect([rows.length, texts(rows).filter((line) => line === "x").length]).toEqual([255, 250]);
  });

  test("200 walks over lines that stand close together read each as often as it is there", async () => {
    const random = randomOf(20_270_101);
    const upTo = (most: number) => Math.floor(random() * most);
    for (let walk = 0; walk < 200; walk += 1) {
      const count = upTo(120);
      const spread = 1 + upTo(40);
      const lines = Array.from({ length: count }, () => ({
        ns: NOW - BigInt(1 + upTo(spread)),
        line: `l${upTo(6)}`,
        fields: { _stream: `{a="${upTo(3)}"}` },
      }));
      const kept = { start: NOW - BigInt(upTo(spread + 2)), end: NOW - BigInt(upTo(2)) };
      const range = kept.start < kept.end ? kept : HOUR;
      const keyOf = (ns: bigint, line: string, stream: unknown) => `${isoNanos(ns)} ${line} ${stream}`;
      const inside = lines.filter(({ ns }) => ns >= range.start && ns < range.end);
      const size = [1, 2, 3, 5, 8, 13, 119, 120, 121][upTo(9)] as number;
      // oxlint-disable-next-line no-await-in-loop -- one walk at a time, so a failure names its own.
      const { rows, messages } = await paged(logStore(lines, { seed: walk }), size, { request: { direction, range } });
      const read = rows.map(([time, line, stream]) => `${time} ${line} ${stream}`);
      expect({ walk, read: read.toSorted() }).toEqual({
        walk,
        read: inside.map(({ ns, line, fields }) => keyOf(ns, line, fields._stream)).toSorted(),
      });
      expectOrder(rows, direction);
      expect(messages.length).toBe(inside.length === 0 ? 1 : 0);
    }
  });
});

test("the newest line comes first, with its fields behind its text", async () => {
  const store = logStore([
    { ns: NOW - BigInt(2), line: "a", fields: { app: "shop", env: "prod" } },
    { ns: NOW - BigInt(1), line: "b", fields: { trace: "t", ms: "5", app: "shop" } },
  ]);
  const { source, pageApplied } = await start(store.send);
  expect(source.columns.map(({ name }) => name)).toEqual(["time", "line", "app", "env", "ms", "trace", "_stream"]);
  const stream = '{app="shop"}';
  expect(await drain(source)).toEqual([
    ["2026-12-31T22:04:04.999999999Z", "b", "shop", undefined, "5", "t", stream],
    ["2026-12-31T22:04:04.999999998Z", "a", "shop", "prod", undefined, undefined, stream],
  ]);
  expect([source.sparseRows, pageApplied]).toEqual([true, false]);
  expect(await source.close()).toEqual({ rowCount: 2 });
});

test("a field a later part brings is a new column", async () => {
  const lines = everySecond(1_500).map((each, at) => (at === 3 ? { ...each, fields: { late: "x" } } : each));
  const { source } = await start(logStore(lines).send, { page: { limit: 1_500, offset: 0 } });
  expect((await source.next(all)).newColumns).toBeUndefined();
  const { newColumns, rows } = await source.next(all);
  expect([newColumns, rows.at(-4)?.at(-1)]).toEqual([[{ name: "late" }], "x"]);
});

describe("what is asked for", () => {
  test("a page's rows and one, over the range that was fixed, by the time alone", async () => {
    const store = logStore(everySecond(3_000));
    const { source } = await start(store.send, { page: { limit: 501, offset: 0 } });
    expect(store.requests).toEqual([
      {
        route: "query",
        params: {
          query: `${REQUEST.query}\n| sort by (_time) desc limit 502`,
          time: "2026-12-31T22:04:05.000000000Z",
          start: "2026-12-31T21:04:05.000000000Z",
          end: "2026-12-31T22:04:05.000000000Z",
        },
        answers: "lines",
      },
    ]);
    expect(await drain(source)).toHaveLength(501);
    expect(store.requests).toHaveLength(1);
  });

  test.each([
    [false, "backward", "| sort by (_time) desc limit 2"],
    [true, "backward", "| sort by (_time desc, _stream_id) limit 2"],
    [false, "forward", "| sort by (_time) limit 2"],
    [true, "forward", "| sort by (_time) limit 2"],
  ] as const)("with the stream %p, %s: %s", async (sortsByStream, direction, pipe) => {
    const store = logStore([]);
    await start(store.send, { sortsByStream, request: { direction }, page: { limit: 1, offset: 0 } });
    expect(store.requests[0]?.params?.query).toBe(`${REQUEST.query}\n${pipe}`);
  });

  test.each([
    [false, "backward", "| sort by (_time) desc limit 2"],
    [true, "backward", '| format "<_time>" as _time\n| sort by (_time desc, _stream_id) limit 2'],
    [true, "forward", '| format "<_time>" as _time\n| sort by (_time) limit 2'],
  ] as const)("behind a pipe of the query, with the stream %p, %s: %s", async (sortsByStream, direction, pipe) => {
    const store = logStore([]);
    const request = readRequest("# since=1h\n* | drop_empty_fields", NOW) as RequestOf<"lines">;
    await start(store.send, { sortsByStream, request: { ...request, direction }, page: { limit: 1, offset: 0 } });
    expect(store.requests[0]?.params?.query).toBe(`${request.query}\n${pipe}`);
  });

  test("everything at once is five thousand lines to a request, with the last one read again", async () => {
    const store = logStore(everySecond(3_599).concat(everySecond(3_599), everySecond(3_599)));
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(10_797);
    expect(store.limits()).toEqual([5_001, 5_003, 5_002]);
    expect(await source.close()).toEqual({ rowCount: 10_797 });
  });

  test("the range stays the first page's, whatever came in the meantime", async () => {
    const store = logStore(everySecond(1_000));
    const positions = createPositions();
    await paged(store, 300, { positions }, () => {
      store.lines.push({ ns: NOW - BigInt(1), line: "late" }, { ns: NOW + BigInt(5), line: "later" });
    });
    expect(new Set(store.requests.map(({ params }) => params?.start)).size).toBe(1);
    expect(new Set(store.requests.map(({ params }) => params?.time)).size).toBe(1);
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

describe("a query inside of the query", () => {
  const inner = readRequest(`# since=1h\n${INNER}`, NOW) as RequestOf<"lines">;
  /** The one error of each user stands at the newest line, or at the oldest, so a narrowed range does not hold it. */
  const lines = (errors: "first" | "last"): StoredLine[] =>
    Array.from({ length: 100 }, (_, at) => ({
      ns: NOW - BigInt(100 - at) * SECOND,
      line: at === (errors === "first" ? 0 : 99) ? "error" : `line ${at}`,
      fields: { user: "u1" },
    }));

  test.each(DIRECTIONS)("reads the range of the run on every page, and no line is lost, %s", async (direction) => {
    const store = logStore(lines(direction === "backward" ? "last" : "first"));
    const { rows, messages } = await paged(store, 30, { request: { ...inner, direction } });
    expect([rows.length, new Set(texts(rows)).size, messages]).toEqual([100, 100, []]);
    expectOrder(rows, direction);
    const ranges = store.requests.map(({ params }) => `${params?.start} ${params?.end}`);
    expect(new Set(ranges)).toEqual(new Set([`${isoNanos(HOUR.start as bigint)} ${isoNanos(HOUR.end as bigint)}`]));
  });

  test("gets the page's own range as a pipe, and the first page none", async () => {
    const store = logStore(lines("last"));
    await paged(store, 60, { request: inner });
    const [first, second] = store.requests.map(({ params }) => params?.query);
    expect(first).toBe(`${inner.query}\n| sort by (_time) desc limit 62`);
    expect(second).toStartWith(`${inner.query}\n| filter _time:>=${isoNanos(HOUR.start as bigint)} _time:<2026-12-31T`);
  });
});

describe("a range of the query's own", () => {
  const own = (query: string) => readRequest(query, NOW) as RequestOf<"lines">;
  const TIMES = { start: "2026-12-31T21:04:05Z", end: "2026-12-31T22:04:04.999999999Z", hasTimeFilter: true };
  const sending = (store: LogStore, times: object = TIMES) => {
    const asked: string[] = [];
    const send: Send = async (request) => {
      asked.push(request.route);
      return request.route === "timeRange" ? answered(times) : store.send(request);
    };
    return { asked, send };
  };

  test.each(DIRECTIONS)("is asked for once, and only the side a page moved is sent, %s", async (direction) => {
    const store = logStore(everySecond(100));
    const { asked, send } = sending(store);
    const { rows, messages } = await paged({ send }, 40, { request: { ...own("_time:1h"), direction } });
    expect([rows.length, messages, asked]).toEqual([100, [], ["timeRange", "query", "query", "query"]]);
    const moved = direction === "backward" ? "end" : "start";
    expect(store.requests.map(({ params }) => Object.keys(params ?? {}))).toEqual([
      ["query", "time"],
      ["query", "time", moved],
      ["query", "time", moved],
    ]);
    expect(new Set(store.requests.map(({ params }) => params?.time))).toEqual(new Set([isoNanos(NOW)]));
  });

  test("is told where no line is in it, and that it counts beside the first line's", async () => {
    const { send } = sending(logStore([]));
    expect(messagesOf(await start(send, { request: own("_time:1h") }))).toEqual([
      "The server answers no matching line between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.",
    ]);
    expect(messagesOf(await start(send, { request: own("# since=1h\n_time:1h") }))).toEqual([
      "The server answers no matching line between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z. The query's own _time filter counts too.",
    ]);
  });

  test("is none where the server finds no filter on the time", async () => {
    const store = logStore(everySecond(5));
    const { send } = sending(store, { ...TIMES, hasTimeFilter: false });
    const read = await start(send, { request: own("_time:1m or x") });
    expect(messagesOf(read)).toEqual([expect.stringContaining("No range is written, so the last hour is read")]);
    expect(store.requests[0]?.params).toMatchObject({ start: isoNanos(HOUR.start), end: isoNanos(HOUR.end) });
  });

  test("is another run's only where it is another range", async () => {
    const run = async (positions: Positions, end: string, offset: number) => {
      const { send } = sending(logStore(everySecond(100)), { ...TIMES, end });
      const read = await start(send, { positions, request: own("_time:x"), page: { limit: 31, offset } });
      await drain(read.source);
      await read.source.close();
      return messagesOf(read);
    };
    const positions = createPositions();
    for (const offset of [0, 0, 30]) {
      // oxlint-disable-next-line no-await-in-loop -- one page behind the other.
      expect(await run(positions, TIMES.end, offset)).toEqual([]);
    }
    await run(positions, "2026-12-31T22:04:05.999999999Z", 0);
    expect(await run(positions, TIMES.end, 30)).toEqual([
      expect.stringContaining("newest run of this query, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:06Z."),
    ]);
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

  test("is said once where the last page begins with the last row of the one before", async () => {
    const { rows, messages } = await paged(logStore(everySecond(80)), 50, { request: { limit: 51 } });
    expect([rows.length, messages.length]).toEqual([51, 1]);
  });
});

describe("one nanosecond that holds as many lines as a request may ask for", () => {
  const crowd = (count: number): StoredLine[] => [
    ...Array.from({ length: count }, (_, at) => ({ ns: EDGE, line: `crowd ${at}` })),
    { ns: EDGE - SECOND, line: "before" },
    { ns: EDGE + SECOND, line: "behind" },
  ];

  test.each(DIRECTIONS)("is told of once, and the read goes on behind it, %s", async (direction) => {
    for (const unlimited of [true, false]) {
      const store = logStore(crowd(10_500), { seed: "fixed" });
      const read = unlimited
        ? // oxlint-disable-next-line no-await-in-loop -- one read at a time.
          await start(store.send, { request: { direction } }).then(async ({ source }) => ({
            rows: await drain(source),
            messages: messagesOf((await source.close()) ?? {}),
          }))
        : // oxlint-disable-next-line no-await-in-loop -- as above.
          await paged(store, 5_000, { request: { direction } });
      expect([read.rows.length, new Set(texts(read.rows)).size]).toEqual([10_002, 10_002]);
      expect(read.messages).toEqual([
        "One request asks for at most 10,000 lines, and as many or more stand at 2026-12-31T22:02:25.123456789Z, so some of them may be missing here. Narrow the query to see them.",
      ]);
    }
  });

  test("is read whole with one line fewer", async () => {
    const store = logStore(crowd(9_999));
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(10_001);
    expect(await source.close()).toEqual({ rowCount: 10_001 });
  });

  test("is told of where the written limit ends in it", async () => {
    const { rows, messages } = await paged(logStore(crowd(10_500), { seed: "fixed" }), 20_000, {
      request: { limit: 10_001 },
    });
    expect([rows.length, messages]).toEqual([10_001, [expect.stringContaining("as many or more stand at")]]);
  });
});

describe("a part that is too large", () => {
  const long = (count: number, size: number, at: (index: number) => bigint): StoredLine[] =>
    Array.from({ length: count }, (_, index) => ({ ns: at(index), line: `long ${index} ${"x".repeat(size)}` }));
  const MIB = 1_048_576;
  /** What the client stops an answer at. */
  const bytes = 32 * MIB;

  test("501 lines of 200 KB are one request too many, and then parts of 8 MiB", async () => {
    const store = logStore(
      long(600, 200_000, (at) => NOW - BigInt(at + 1) * SECOND),
      { bytes },
    );
    const { source } = await start(store.send, { page: { limit: 501, offset: 0 } });
    expect(await drain(source)).toHaveLength(501);
    expect(store.limits().slice(0, 4)).toEqual([502, 50, 42, 42]);
    expect(store.requests.length).toBeLessThan(15);
  });

  test.each(DIRECTIONS)("long lines behind short ones, %s", async (direction) => {
    const lines = everySecond(950).map((each, at) =>
      at < 150 || at >= 800 ? each : { ...each, line: `${each.line} ${"x".repeat(15_000)}` },
    );
    const store = logStore(lines, { bytes });
    const { rows } = await paged(store, 500, { request: { direction } });
    expect([new Set(texts(rows)).size, store.requests.length]).toEqual([950, 2]);
  });

  test("a burst is not felt in the parts behind it", async () => {
    const lines = everySecond(3_500).map((each, at) =>
      at >= 3_000 && at < 3_050 ? { ...each, line: "x".repeat(900_000) } : each,
    );
    const store = logStore(lines, { bytes });
    const { source } = await start(store.send);
    expect(await drain(source)).toHaveLength(3_500);
    expect(Math.max(...store.limits().slice(-2))).toBeGreaterThan(1_000);
    expect(store.requests.length).toBeLessThan(30);
  });

  test("the lines that are read again count with their size", async () => {
    const crowd = long(60, 200_000, (at) => (at < 45 ? EDGE : EDGE - BigInt(at) * SECOND));
    const store = logStore([...crowd, ...everySecond(20)], { bytes: 12 * MIB });
    const { rows } = await paged(store, 30);
    expect([rows.length, new Set(texts(rows)).size]).toEqual([80, 80]);
    expect(store.requests.length).toBeLessThan(30);
  });

  test("for the server's memory is asked for again with a tenth, which stays", async () => {
    const store = logStore(everySecond(400, { line: "x".repeat(1_000) }), { memory: 60_000 });
    const { source } = await start(store.send, { page: { limit: 401, offset: 0 } });
    expect(await drain(source)).toHaveLength(400);
    expect(store.limits().slice(0, 2)).toEqual([402, 40]);
    expect(Math.max(...store.limits().slice(1))).toBe(42);
  });

  test("down to one line beside those that are read again, and then it is the failure", async () => {
    const asks: number[] = [];
    const store = logStore(everySecond(3, { line: "x".repeat(1_000) }), { memory: 1_100 });
    const send: Send = (request) => {
      asks.push(askedOf(request).limit);
      return store.send(request);
    };
    const failed = start(send, { page: { limit: 501, offset: 0 } }).then(({ source }) => drain(source));
    await expect(failed).rejects.toMatchObject({
      kind: "query",
      message:
        "not enough memory: the running queries may use up to 60MB together. Read fewer lines with limit, or a shorter range.",
    });
    expect(asks).toEqual([502, 50, 5, 1, 3, 2]);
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

describe("an answer of a part of the storage", () => {
  const allowed = { allowsPartial: true };

  test("is told of on every page it is true of", async () => {
    const pages = async (partial: (boolean | undefined)[], request: Partial<RequestOf<"lines">>) => {
      const store = logStore(everySecond(80));
      const send: Send = async (asked) => ({
        ...(await store.send(asked)),
        partial: partial[store.requests.length - 1],
      });
      return (await paged({ send }, 30, { request })).messages;
    };
    const told = expect.stringContaining("Part of the server's storage did not answer, so lines may be missing here.");
    expect(await pages([true, true, true], allowed)).toEqual([told, told, told]);
    expect(await pages([false, true, false], allowed)).toEqual([told]);
    const untold = expect.stringContaining("this server does not say whether this is one.");
    expect(await pages([undefined, undefined, undefined], allowed)).toEqual([untold, untold, untold]);
    expect(await pages([undefined, undefined, undefined], {})).toEqual([]);
  });
});

describe("an answer that is none of VictoriaLogs's", () => {
  const at = (time: string) => ({ _time: time, _msg: "x" });
  const inside = at("2026-12-31T22:00:00Z");
  test.each<[string, readonly Record<string, string>[]]>([
    ["a line without a time", [{ _msg: "x" }]],
    ["a time that is none", [at("1798754645")]],
    ["a line before the range", [at("2026-12-31T21:04:04.999999999Z")]],
    ["a line at the end of the range", [at("2026-12-31T22:04:05Z")]],
    ["an older line before a newer one", [at("2026-12-31T22:00:00Z"), at("2026-12-31T22:00:00.000000001Z")]],
    ["more lines than were asked for", Array(12).fill(inside)],
  ])("%s", async (_what, lines) => {
    const page = { limit: 10, offset: 0 };
    await expect(start(async () => answeredLines(lines), { page })).rejects.toMatchObject({
      kind: "connection",
      message: "The answer is not one of VictoriaLogs. Check Host, Port and Path prefix.",
    });
  });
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
    const store = logStore(everySecond(3_600).concat(everySecond(3_600)));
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

describe("two runs of one text over two ranges", () => {
  const store = logStore(everySecond(300));
  const SAID = "This page goes on in the newest run of this query, from 2026-12-31T21:04:06Z to 2026-12-31T22:04:06Z.";
  const page = (positions: Positions, later: number, offset: number) => {
    const by = BigInt(later) * SECOND;
    return start(store.send, {
      positions,
      page: { limit: 51, offset },
      request: { range: { start: HOUR.start + by, end: HOUR.end + by }, now: NOW + by },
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
