/**
 * The rows of a statement as `start` reads them, over a text transport that hands each page's body out in the parts a
 * test cuts it into: every kind of page cut at every byte, a row that is large by itself, and what is let go of on the
 * cluster where nobody reads on. tests/integration/rows-as-asked.test.ts reads one over real sockets.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import type { TextRequest } from "@libredb/provider-sdk/net";
import { SearchHttpTransport } from "../../src/http-transport";
import { type SearchAnswer, type SearchDialectId, SearchTransportError } from "../../src/transport";
import { loopbackEgress } from "../helpers/egress";

const MIB = 1_048_576;
const PRODUCTS = ["elasticsearch", "opensearch"] as const;
/** A page's body, and whether nothing comes after its parts, not its end either. */
type Page = { readonly status?: number; readonly parts: readonly (string | Buffer)[]; readonly stalls?: boolean };

/** What became of a page's body. */
interface Body {
  taken: number;
  closed: boolean;
}

/** A cluster that answers a statement with `pages`, one after the other, and any close of a cursor. */
function cluster(dialect: SearchDialectId, pages: readonly Page[]) {
  const asked: Record<string, unknown>[] = [];
  const released: unknown[] = [];
  const bodies: Body[] = [];
  const transport = new SearchHttpTransport(dialect, { host: "127.0.0.1" }, loopbackEgress().source, () => ({
    request: async ({ url, body }: TextRequest) => {
      expect(new URL(url).pathname.endsWith("/_sql/close") || url.endsWith("/close")).toBe(true);
      released.push(JSON.parse(body ?? "null"));
      return { status: 200, contentType: "application/json", retryAfter: null, text: '{"succeeded":true}' };
    },
    requestInParts: async ({ body, signal }: TextRequest) => {
      // As the SDK's transport, which sends nothing then.
      if (signal.aborted) throw new SearchTransportError("cancelled", "The request was cancelled");
      asked.push(JSON.parse(body ?? "null") as Record<string, unknown>);
      const { status = 200, parts, stalls = false } = pages[asked.length - 1]!;
      const state: Body = { taken: 0, closed: false };
      const over = Promise.withResolvers<null>();
      let waits = false;
      // Nobody may be reading.
      over.promise.catch(() => undefined);
      bodies.push(state);
      return {
        status,
        contentType: "application/json",
        retryAfter: null,
        read: async () => {
          // As the SDK's body: one read at a time.
          if (waits) throw new SearchTransportError("engine", "The answer is being read already");
          if (state.taken === parts.length) {
            waits = stalls;
            return stalls ? over.promise : null;
          }
          state.taken += 1;
          return Buffer.from(parts[state.taken - 1]!);
        },
        rest: async () => parts.map(String).join(""),
        close: () => {
          state.closed = true;
          over.reject(new SearchTransportError("cancelled", "The answer was closed"));
        },
      };
    },
    close: () => undefined,
  }));
  const start = (): SearchAnswer => transport.start("SELECT * FROM t", new AbortController().signal);
  return { asked, released, bodies, start, answer: start() };
}

const COLUMNS = '[{"name":"n","type":"long"},{"name":"t","type":"keyword"}]';

/** A page as the product writes it: Elasticsearch on one line, OpenSearch indented and with its counts behind the rows. */
function page(dialect: SearchDialectId, rows: string, { columns = true, cursor = "" } = {}): string {
  if (dialect === "elasticsearch") {
    return `{${columns ? `"columns":${COLUMNS},` : ""}"rows":[${rows}]${cursor && `,"cursor":"${cursor}"`}}`;
  }
  return `{\n  ${columns ? `"schema": ${COLUMNS},\n  ` : ""}"datarows": [\n    ${rows}\n  ],\n  "total": 9,\n  "size": 2,\n  "status": 200${cursor && `,\n  "cursor": "${cursor}"`}\n}`;
}

async function allOf(answer: SearchAnswer): Promise<(readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
  while (!answer.ended) rows.push(...(await answer.read()));
  return rows;
}

const failureOf = async (run: Promise<unknown>): Promise<SearchTransportError> => {
  const caught = await run.catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(SearchTransportError);
  return caught as SearchTransportError;
};

/** `text` in the parts a cut at every byte of it leaves. */
const cuts = (text: string): Buffer[][] => {
  const bytes = Buffer.from(text);
  return Array.from({ length: bytes.length - 1 }, (_, at) => [bytes.subarray(0, at + 1), bytes.subarray(at + 1)]);
};

afterEach(() => {
  jest.useRealTimers();
});

describe.each(PRODUCTS)("a statement's answer (%s)", (dialect) => {
  const FIRST = page(dialect, '[1,"a]é\\""],[9007199254740993,null]', { cursor: "c1" });
  const LAST = page(dialect, '[3,"z"]', { columns: false });
  const ROWS = [
    [1, 'a]é"'],
    ["9007199254740993", null],
    [3, "z"],
  ];

  test("is its rows and its columns, wherever its pages are cut", async () => {
    for (const parts of cuts(FIRST)) {
      const { answer, asked, released } = cluster(dialect, [{ parts }, { parts: [LAST] }]);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(await allOf(answer)).toEqual(ROWS);
      expect([answer.fieldNames, answer.columnTypes, answer.rowCount]).toEqual([
        ["n", "t"],
        { n: "long", t: "keyword" },
        3,
      ]);
      expect([asked.length, asked[1], released]).toEqual([2, { cursor: "c1" }, []]);
    }
    for (const parts of cuts(LAST)) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(await allOf(cluster(dialect, [{ parts: [FIRST] }, { parts }]).answer)).toEqual(ROWS);
    }
  });

  test("asks for the page after one only once its rows are asked for, and for none after the last", async () => {
    const { answer, asked } = cluster(dialect, [{ parts: [FIRST] }, { parts: [LAST] }]);

    expect(asked).toEqual([]);
    expect(await answer.read()).toHaveLength(2);
    expect(await answer.read()).toEqual([]);
    expect([asked.length, answer.ended]).toEqual([1, false]);
    expect(await answer.read()).toEqual([[3, "z"]]);
    expect(await answer.read()).toEqual([]);
    expect([asked.length, answer.ended]).toEqual([2, true]);
    expect(await answer.read()).toEqual([]);
    expect(asked).toHaveLength(2);
  });

  test("counts the bytes of its rows as they came, without what stands beside them", async () => {
    const { answer } = cluster(dialect, [{ parts: [page(dialect, '[1,"a"],[2,"b"]')] }]);

    await allOf(answer);

    expect(answer.rowBytes).toBeGreaterThanOrEqual('[1,"a"],[2,"b"]'.length);
    expect(answer.rowBytes).toBeLessThan('[1,"a"],[2,"b"]'.length + 40);
  });

  test("says that a row is large once 1 MiB of it came, with the rows before it", async () => {
    const body = page(dialect, `[1,"a"],[2,"${"x".repeat(3 * MIB)}"],[3,"${"y".repeat(2 * MIB)}"]`);
    const parts = Array.from({ length: Math.ceil(body.length / 65_536) }, (_, at) =>
      body.slice(at * 65_536, (at + 1) * 65_536),
    );
    const { answer, bodies } = cluster(dialect, [{ parts }]);

    const said: [number, number | undefined][] = [];
    while (!answer.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      const rows = await answer.read();
      if (rows.length > 0 || answer.nextRowBytes !== undefined) said.push([rows.length, answer.nextRowBytes]);
      if (said.length === 2 && answer.nextRowBytes !== undefined) expect(bodies[0]!.taken).toBeLessThan(20);
    }

    expect(said).toEqual([
      [1, undefined],
      [0, PAGE_MAX_BYTES],
      [1, undefined],
      [0, PAGE_MAX_BYTES],
      [1, undefined],
    ]);
  });

  test("refuses a row of more than 32 MiB with what to ask for instead, and reads no more of it", async () => {
    const parts = [
      page(dialect, '[1,"').split('[1,"')[0]! + '[1,"',
      ...Array.from({ length: 40 }, () => "x".repeat(MIB)),
    ];
    const { answer, bodies } = cluster(dialect, [{ parts }]);

    const failure = await failureOf(allOf(answer));

    expect(failure.message).toBe(
      "One row of the result is larger than 32 MiB and cannot be read here. Select fewer columns.",
    );
    expect([failure.category, bodies[0]!.closed, bodies[0]!.taken < 36]).toEqual(["engine", true, true]);
  });

  test("refuses more than 16 MiB beside a page's rows", async () => {
    const parts = [
      `${page(dialect, "").slice(0, -1).trimEnd()},"x":"`,
      ...Array.from({ length: 40 }, () => "x".repeat(MIB)),
    ];
    const { answer, bodies } = cluster(dialect, [{ parts }]);

    const failure = await failureOf(allOf(answer));

    expect(failure.message).toBe(
      "The cluster sent more than 16 MiB beside the rows of one page, so it was not read. Select fewer columns.",
    );
    expect(bodies[0]!.taken).toBeLessThan(20);
  });

  /** The first page in four parts, its cursor in the last, and rows of 700 KB in the two between. */
  const INNER = page(dialect, '[1,"a"],[2,"|"],[3,"|"]', { cursor: "c1" }).split("|");
  const FOUR = [INNER[0]!, `${"x".repeat(700_000)}${INNER[1]!}`, "y".repeat(700_000), INNER[2]!];

  test("closed early reads its page to the end for its cursor, and releases that one", async () => {
    const first = cluster(dialect, [{ parts: FOUR }, { parts: [LAST] }]);
    expect(await first.answer.read()).toEqual([[1, "a"]]);
    await Promise.all([first.answer.close(), first.answer.close()]);
    expect([first.released, first.bodies]).toEqual([[{ cursor: "c1" }], [{ taken: 4, closed: true }]]);
    const failure = await failureOf(Promise.resolve(first.answer.read()));
    expect([failure.category, failure.message]).toEqual([
      "cancelled",
      "The result was closed, so no more of it is read",
    ]);

    // On a page after the first, the cursor that came with that page.
    const second = cluster(dialect, [
      { parts: [FIRST] },
      { parts: cuts(page(dialect, "[3,1],[4,2]", { columns: false, cursor: "c2" }))[20]! },
    ]);
    for (let reads = 0; reads < 3; reads += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      await second.answer.read();
    }
    await second.answer.close();
    expect([second.released, second.bodies[1]]).toEqual([[{ cursor: "c2" }], { taken: 2, closed: true }]);

    const last = cluster(dialect, [{ parts: [FIRST] }, { parts: cuts(LAST)[8]! }]);
    for (let reads = 0; reads < 3; reads += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      await last.answer.read();
    }
    await last.answer.close();
    // The last page came without one, so nothing is left to release.
    expect([last.released, last.bodies[1]]).toEqual([[], { taken: 2, closed: true }]);

    const whole = cluster(dialect, [{ parts: [FIRST] }, { parts: [LAST] }]);
    await allOf(whole.answer);
    await whole.answer.close();
    expect(whole.released).toEqual([]);
  });

  test("closed early reads no row of 1 MiB or more, for which nobody made room", async () => {
    const [head, , tail] = INNER;
    const parts = [head!, ...Array.from({ length: 30 }, () => "x".repeat(MIB / 4)), tail!];
    const { answer, released, bodies } = cluster(dialect, [{ parts }]);
    await answer.read();

    await answer.close();

    expect([released, bodies]).toEqual([[], [{ taken: 5, closed: true }]]);
  });

  test("closed early reads no more than 16 MiB that a page holds beside its rows", async () => {
    const [head, ...rest] = page(dialect, '[1,"a"],[2,"b"]', { cursor: "c1" }).split(',[2,"b"]');
    const note = Array.from({ length: 30 }, () => "x".repeat(MIB));
    // Behind the end of the rows, a member that goes on for 30 MiB.
    const [end, ...after] = rest.join("").split("]");
    const parts = [`${head!},[2,"b"]${end!}],"note":"`, ...note, '"', after.join("]")];
    const { answer, released, bodies } = cluster(dialect, [{ parts }]);
    await answer.read();

    await answer.close();

    expect([released, bodies]).toEqual([[], [{ taken: 17, closed: true }]]);
  });

  test("closed early leaves no timer behind", async () => {
    // Its page is the last one, so no request to release a cursor sets a timer of its own.
    const { answer, bodies } = cluster(dialect, [{ parts: page(dialect, '[1,"a"],[2,"|"]').split("|") }]);
    await answer.read();

    jest.useFakeTimers();
    await answer.close();

    expect([jest.getTimerCount(), bodies]).toEqual([0, [{ taken: 2, closed: true }]]);
  });

  test.each([
    ["is no page", { parts: [LAST.slice(0, 8), "tru]"] }],
    ["is cut", { parts: [LAST.slice(0, 8), LAST.slice(8, -4)] }],
    ["never comes", { parts: [LAST.slice(0, 8)], stalls: true }],
  ] satisfies [string, Page][])(
    "closed early on a page whose rest %s releases the cursor before it",
    async (_, bad) => {
      const { answer, released, bodies } = cluster(dialect, [{ parts: [FIRST] }, bad]);
      for (let reads = 0; reads < 3; reads += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
        await answer.read();
      }

      jest.useFakeTimers();
      const closed = Promise.resolve(answer.close());
      for (let turns = 0; turns < 20; turns += 1) {
        // oxlint-disable-next-line no-await-in-loop -- the reads of the rest settle in turns of their own.
        await Promise.resolve();
        if (turns === 10) jest.advanceTimersByTime(5_000);
      }
      await closed;

      expect([released, bodies[1]!.closed]).toEqual([[{ cursor: "c1" }], true]);
    },
  );

  test("closed while a read waits gives its page up, and that read", async () => {
    const { answer, released, bodies } = cluster(dialect, [{ parts: [FOUR[0]!], stalls: true }]);
    await answer.read();

    const next = failureOf(Promise.resolve(answer.read()));
    await answer.close();

    expect((await next).message).toBe("The result was closed, so no more of it is read");
    expect([released, bodies]).toEqual([[], [{ taken: 1, closed: true }]]);
  });

  test("closed while its next page is on its way lets go of that page too", async () => {
    const { answer, released, bodies } = cluster(dialect, [{ parts: [FIRST] }, { parts: [LAST] }]);
    await answer.read();
    await answer.read();

    const next = failureOf(Promise.resolve(answer.read()));
    await answer.close();

    expect((await next).category).toBe("cancelled");
    expect([released, bodies[1]]).toEqual([[{ cursor: "c1" }], { taken: 0, closed: true }]);
  });

  test.each([
    [
      "that the cluster refuses",
      { status: 400, parts: ['{"error":{"type":"x","reason":"no context"},"status":400}'] },
      "no context",
    ],
    ["that is no JSON", { parts: ["<html>"] }, "answered a SQL result the client could not read"],
    ["whose rows are no JSON", { parts: [page(dialect, "[tru]")] }, "answered a SQL result the client could not read"],
    ["that is cut", { parts: [LAST.slice(0, -4)] }, "answered a SQL result the client could not read"],
    ["with a row of another width", { parts: [page(dialect, "[1]")] }, "1 value"],
  ] satisfies [string, Page, string][])(
    "fails with a later page %s, and releases its cursor once",
    async (_, bad, words) => {
      const { answer, asked, released } = cluster(dialect, [{ parts: [FIRST] }, bad]);

      const failure = await failureOf(allOf(answer));

      expect(failure.message).toContain(words);
      expect(released).toEqual([{ cursor: "c1" }]);
      // Every read after it fails with the same words, and asks for nothing.
      expect(await failureOf(Promise.resolve(answer.read()))).toBe(failure);
      expect([answer.ended, asked.length]).toEqual([false, 2]);
    },
  );

  test("ends with a page whose cursor is empty", async () => {
    const { answer, asked } = cluster(dialect, [{ parts: [FIRST.replace('"c1"', '""')] }]);

    expect(await allOf(answer)).toHaveLength(2);
    expect(asked).toHaveLength(1);
  });

  test("whose rows come before their columns is refused, and one of no columns has no rows", async () => {
    const [key, rows] = dialect === "elasticsearch" ? ["columns", "rows"] : ["schema", "datarows"];

    const failure = await failureOf(
      allOf(cluster(dialect, [{ parts: [`{"${rows}":[[1,"a"]],"${key}":${COLUMNS}}`] }]).answer),
    );
    expect(failure.message).toContain("the client could not read");

    const { answer } = cluster(dialect, [{ parts: [`{"${rows}":[[1,"a"]]}`] }]);
    expect(await allOf(answer)).toEqual([]);
    expect([answer.fieldNames, answer.rowCount]).toEqual([null, 0]);
  });
});

test("Elasticsearch keeps what a waiting statement reads from for a minute, and OpenSearch is not asked to", async () => {
  const asked = PRODUCTS.map(async (dialect) => {
    const answered = cluster(dialect, [
      { parts: [page(dialect, "", { cursor: "c1" })] },
      { parts: [page(dialect, "")] },
    ]);
    await allOf(answered.answer);
    return answered.asked;
  });

  expect(await Promise.all(asked)).toEqual([
    [{ query: "SELECT * FROM t", field_multi_value_leniency: true, page_timeout: "1m" }, { cursor: "c1" }],
    [{ query: "SELECT * FROM t" }, { cursor: "c1" }],
  ]);
});

describe("a statement in the line for a place", () => {
  /** Eight statements that hold a place each, and one that waits. The first one's page can be read to its end. */
  async function line() {
    const held = { parts: [page("elasticsearch", '[1,"a"],').slice(0, -2)], stalls: true };
    const { answer, start, asked } = cluster("elasticsearch", [
      { parts: [page("elasticsearch", "")] },
      ...Array.from({ length: 8 }, () => held),
    ]);
    const first = [answer, ...Array.from({ length: 7 }, start)];
    await Promise.all(first.map((each) => each.read()));
    const waiting = start();
    return { answer, start, asked, waiting, read: waiting.read() };
  }

  test("is let go of without a wait for the ones before it", async () => {
    const { asked, waiting, read } = await line();

    await waiting.close();

    expect((await failureOf(read)).category).toBe("cancelled");
    expect(asked).toHaveLength(8);
  });

  test("hands its place on where it is let go of in the moment its turn comes", async () => {
    const { answer, start, asked, waiting, read } = await line();
    const next = start();
    const itsRead = next.read();

    await answer.read();
    await waiting.close();

    expect((await failureOf(read)).category).toBe("cancelled");
    expect(await itsRead).toEqual([[1, "a"]]);
    expect(asked).toHaveLength(9);
  });
});

test("a refusal that OpenSearch answers a later page with under HTTP 200 is that refusal", async () => {
  const refusal = '{"error":{"reason":"r","details":"no such index","type":"IndexNotFoundException"},"status":404}';
  const { answer, released } = cluster("opensearch", [
    { parts: [page("opensearch", '[1,"a"]', { cursor: "c1" })] },
    { parts: [refusal] },
  ]);

  const failure = await failureOf(allOf(answer));

  expect([failure.category, failure.message, released]).toEqual([
    "unknown-object",
    "no such index",
    [{ cursor: "c1" }],
  ]);
});
