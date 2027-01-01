/**
 * A result read page by page through the SDK's own pump, over services held in memory: that no row is missing or twice
 * however a page ends, that a request is sent for a pull that needs it and for nothing else, and what a run says of
 * its end.
 */
import { describe, expect, test } from "bun:test";
import { type PageBound, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { AzureError } from "../../src/errors";
import { type RunInput, runStatement } from "../../src/execute";
import { KEY_RANGE, NO_ENTITY } from "../../src/notices";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { everyPage, pageOf, type Shown, shown } from "../helpers/paged";
import { cancelled, numbered, type PagedService, pagedService, type ServiceOptions } from "../helpers/paged-service";

const ENTITIES = '{"entities": {"table": "orders"}}';
const BLOBS = '{"blobs": {"container": "many"}}';
const FILTERED = '{"entities": {"table": "orders", "filter": "at gt 1"}}';

function reading(service: Pick<PagedService, "send">, statement = ENTITIES, more: Partial<RunInput> = {}) {
  const positions = createPositions();
  const source = async (page: PageBound) => {
    const run = createRuns().start(undefined);
    const answer = await runStatement({
      send: service.send,
      positions,
      run,
      statement,
      page,
      ofKeyRange: false,
      ...more,
    });
    return answer.results[0]!;
  };
  return {
    positions,
    source,
    page: async (limit: number, offset = 0, maxBytes = PAGE_MAX_BYTES) => {
      const from = await source({ limit, offset });
      return shown(from, await pageOf(from, limit, maxBytes));
    },
    pages: (limit: () => number, maxBytes?: () => number) =>
      everyPage((most, offset) => source({ limit: most, offset }), limit, maxBytes),
    whole: async () => {
      const from = await source({ unlimited: true });
      return shown(from, await pageOf(from, Number.MAX_SAFE_INTEGER));
    },
  };
}

const numbers = (pages: readonly Shown[]) => pages.flatMap(({ rows }) => rows.map(({ at }) => at));
const names = (pages: readonly Shown[]) => pages.flatMap(({ rows }) => rows.map(({ name }) => name));
const upTo = (count: number) => Array.from({ length: count }, (_, at) => at);
const said = ({ page }: Shown) => (page.sourceEnd?.warnings ?? []).map(({ message }) => message);
const blobNames = (count: number) => upTo(count).map((at) => `n/${String(at).padStart(5, "0")} <&>`);

/** A series of numbers below 1 that is the same in each run. */
function series(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state / 2 ** 32;
  };
}

describe("every row comes once", () => {
  test.each([1, 2, 3, 7, 500, 1_000, 5_000])("by pages of %d rows", async (size) => {
    const count = Math.min(2_500, size * 200);
    const entities = reading(pagedService(numbered(count)));
    expect(numbers(await entities.pages(() => size))).toEqual(upTo(count));
    const list = reading(pagedService(blobNames(count)), BLOBS);
    expect(names(await list.pages(() => size))).toEqual(blobNames(count));
  });

  test("as one read", async () => {
    const all = await reading(pagedService(numbered(2_500))).whole();
    expect(numbers([all])).toEqual(upTo(2_500));
    expect(all.page.sourceEnd?.rowCount).toBe(2_500);
  });

  test("where a page is cut by its size one row before the last, which the next page begins with", async () => {
    const service = pagedService(numbered(10, () => 1_000));
    const { page } = reading(service);
    const size = (await page(10)).page.bytes;
    const first = await page(10, 0, size - 1);
    expect(first.page.end).toBe("byte-limit");
    expect(numbers([first])).toEqual(upTo(9));
    expect(first.page.sourceEnd).toEqual({});
    const last = await page(10, 9);
    expect(numbers([last])).toEqual([9]);
    expect(service.requests).toHaveLength(2);
  });

  test("where the row that is left over is the first of a new answer", async () => {
    const { page } = reading(
      pagedService(
        numbered(20, (at) => (at === 10 ? 3_500 : 100)),
        { most: 10 },
      ),
    );
    const first = await page(20, 0, 4_000);
    expect(numbers([first])).toEqual(upTo(10));
    expect(numbers([await page(20, 10)])).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  test("in 40 runs with sizes of chance, for entities and for blobs", async () => {
    for (const seed of upTo(40)) {
      const chance = series(seed);
      const whole = (most: number) => 1 + Math.floor(chance() * most);
      const count = whole(300);
      const options: ServiceOptions = { most: whole(80), isEmpty: (at) => at % whole(4) === 1 };
      const sizes = Array.from({ length: count }, () => whole(3_000));
      const bytes = () => 4_000 + whole(20_000);
      // oxlint-disable-next-line no-await-in-loop -- one run after another, so a failure names its seed.
      const read = await reading(
        pagedService(
          numbered(count, (at) => sizes[at]!),
          options,
        ),
      ).pages(() => whole(60), bytes);
      expect({ seed, rows: numbers(read) }).toEqual({ seed, rows: upTo(count) });
      const list = reading(pagedService(blobNames(count), options), BLOBS);
      const listBytes = () => 600 + whole(4_000);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const listed = await list.pages(() => whole(60), listBytes);
      expect({ seed, rows: names(listed) }).toEqual({ seed, rows: blobNames(count) });
    }
  });
});

describe("a request is sent for a pull that needs it", () => {
  test("and each of one result of entities asks for as many as the first", async () => {
    const service = pagedService(numbered(1_200), { most: 300 });
    const { page } = reading(service);
    await page(501);
    expect(service.requests).toEqual([
      { row: "entities", table: "orders", count: 501 },
      { row: "entities", table: "orders", count: 501, next: { partition: "300/0", row: undefined } },
    ]);
    await page(501, 501);
    expect(service.requests.slice(2).map(({ count }) => count)).toEqual([501, 501]);
    await page(501, 1_002);
    expect(service.requests).toHaveLength(4);
  });

  test("and one of blobs for what the page still needs", async () => {
    const service = pagedService(blobNames(1_200), { most: 300 });
    await reading(service, BLOBS).page(501);
    expect(service.requests).toEqual([
      { row: "blobs", container: "many", count: 501 },
      { row: "blobs", container: "many", count: 201, marker: "300/0" },
    ]);
  });

  test("with the filter, the properties and the prefix of the text each time", async () => {
    const table = pagedService(numbered(4), { most: 2 });
    await reading(table, '{"entities": {"table": "a1b", "filter": "x eq 1", "select": ["at"]}}').page(4);
    expect(table.requests[1]).toEqual({
      row: "entities",
      table: "a1b",
      count: 4,
      filter: "x eq 1",
      select: ["at"],
      next: { partition: "2/0", row: undefined },
    });
    const list = pagedService(["a", "b"], { most: 1 });
    await reading(list, '{"blobs": {"container": "c", "prefix": "p/", "delimiter": "/", "include": ["deleted"]}}').page(
      2,
    );
    expect(list.requests[1]).toEqual({
      row: "blobs",
      container: "c",
      prefix: "p/",
      delimiter: "/",
      include: ["deleted"],
      count: 1,
      marker: "1/0",
    });
  });

  test("and limit ends the result there, without a word and without another request", async () => {
    const service = pagedService(numbered(50));
    const { page } = reading(service, '{"entities": {"table": "orders", "limit": 7}}');
    const first = await page(5);
    expect(numbers([first])).toEqual([0, 1, 2, 3, 4]);
    const second = await page(5, 5);
    expect(numbers([second])).toEqual([5, 6]);
    expect([...said(first), ...said(second)]).toEqual([]);
    expect(numbers([await page(5, 7)])).toEqual([]);
    expect(service.requests.map(({ count }) => count)).toEqual([5, 5]);
  });
});

describe("an answer without a row", () => {
  test("that goes on is followed, and is no end", async () => {
    const service = pagedService(numbered(3), { isEmpty: (at) => at < 5 });
    const first = await reading(service, FILTERED).page(10);
    expect(numbers([first])).toEqual([0, 1, 2]);
    expect(service.requests).toHaveLength(6);
    expect(said(first)).toEqual([]);
  });

  test("that is the end of a filtered table says what may be the cause, and of any other nothing", async () => {
    const none = await reading(pagedService([]), FILTERED).page(10);
    expect(none.page.sourceEnd).toEqual({ rowCount: 0, warnings: [{ message: NO_ENTITY }] });
    expect((await reading(pagedService([])).page(10)).page.sourceEnd).toEqual({ rowCount: 0 });
    expect((await reading(pagedService([]), BLOBS).page(10)).page.sourceEnd).toEqual({ rowCount: 0 });
  });

  test("under a SAS of a range of keys is neither the end nor a count, and says so", async () => {
    const none = await reading(pagedService([]), FILTERED, { ofKeyRange: true }).page(10);
    expect(none.page.sourceEnd).toEqual({ warnings: [{ message: KEY_RANGE }] });
    const some = await reading(pagedService(numbered(2)), ENTITIES, { ofKeyRange: true }).page(10);
    expect(some.page.sourceEnd).toEqual({ warnings: [{ message: KEY_RANGE }] });
  });
});

describe("a run ends early", () => {
  test("after 100 requests, and says what reads the rest", async () => {
    const service = pagedService(numbered(5), { isEmpty: () => true });
    const ended = await reading(service, FILTERED).page(10);
    expect(service.requests).toHaveLength(100);
    expect(ended.page.sourceEnd).toEqual({
      warnings: [
        {
          message:
            "The run stopped after 100 requests, before the end. Compare PartitionKey in filter: the service then reads that part alone.",
        },
      ],
    });
    const list = pagedService(blobNames(150), { most: 1 });
    const { page } = reading(list, BLOBS);
    const first = await page(200);
    expect(first.rows).toHaveLength(100);
    expect(said(first)).toEqual(["The run stopped after 100 requests, before the end. Name a longer prefix."]);
    expect(names([await page(200, 100)])).toEqual(blobNames(150).slice(100));
  });

  test("after 50 seconds, the request that is out then included", async () => {
    let now = 0;
    const clock = () => now;
    const service = pagedService(numbered(50), {
      most: 1,
      before: (at) => {
        now += 20_000;
        if (at === 2) throw new AzureError("timeout", "The server did not answer within 30 seconds.");
      },
    });
    const ended = await reading(service, ENTITIES, { clock }).page(10);
    expect(numbers([ended])).toEqual([0, 1]);
    expect(said(ended)).toEqual([
      "The run stopped after 50 seconds, before the end. Compare PartitionKey in filter: the service then reads that part alone.",
    ]);
    expect(service.within).toEqual([50_000, 30_000, 10_000]);
  });

  test("where the server answers a place twice", async () => {
    const service = pagedService(numbered(9), { most: 2, placeOf: () => "2" });
    const ended = await reading(service).page(10);
    expect(service.requests).toHaveLength(2);
    expect(said(ended)).toEqual(["The server answered the same place twice, so the read was stopped."]);
    expect(ended.page.sourceEnd).not.toHaveProperty("rowCount");
  });
});

describe("a page that fails", () => {
  test("is asked for again from its first row", async () => {
    const service = pagedService(numbered(9), {
      most: 2,
      before: (at) => {
        if (at === 3) throw new AzureError("connection", "gone");
      },
    });
    const { page } = reading(service);
    await page(4);
    await expect(page(4, 4)).rejects.toThrow("gone");
    expect(numbers([await page(4, 4)])).toEqual([4, 5, 6, 7]);
  });

  test("whose place was let go is refused before anything is sent", async () => {
    const service = pagedService(numbered(9));
    const { page } = reading(service);
    await expect(page(4, 4)).rejects.toMatchObject({ kind: "offset-unsupported" });
    await page(3);
    await expect(page(4, 12)).rejects.toMatchObject({ kind: "offset-unsupported" });
    expect(service.requests).toHaveLength(1);
  });
});

test("a whole read leaves the place of the tab that shows the same text", async () => {
  const service = pagedService(numbered(9));
  const { page, whole } = reading(service);
  await page(3);
  await whole();
  expect(numbers([await page(3, 3)])).toEqual([3, 4, 5]);
  expect(service.requests).toHaveLength(3);
});

test("the place of each of the four newest results is held, and a large one pushes out the older", async () => {
  const text = (at: number) => `{"entities": {"table": "orders${at}"}}`;
  const positions = createPositions();
  const from = (at: number, service: PagedService) => reading(service, text(at), { positions });
  const small = pagedService(numbered(9));
  for (const at of upTo(5)) {
    // oxlint-disable-next-line no-await-in-loop -- their order is what is held to.
    await from(at, small).page(3);
  }
  await expect(from(0, small).page(3, 3)).rejects.toMatchObject({ kind: "offset-unsupported" });
  expect(numbers([await from(1, small).page(3, 3)])).toEqual([3, 4, 5]);
  await from(7, pagedService(numbered(9, () => 3_000_000))).page(3, 0);
  await expect(from(4, small).page(3, 3)).rejects.toMatchObject({ kind: "offset-unsupported" });
  expect(numbers([await from(7, small).page(3, 3)])).toEqual([3, 4, 5]);
});

describe("a close", () => {
  test("waits for the request that is out, and ends the run", async () => {
    const runs = createRuns();
    const run = runs.start("r");
    let answer: () => void = () => undefined;
    const service = pagedService(numbered(9), {
      most: 2,
      before: (at) => {
        if (at === 0) return undefined;
        return new Promise((resolve, reject) => {
          answer = resolve;
          run.signal.addEventListener("abort", () => reject(cancelled()));
        });
      },
    });
    const source = await reading(service, ENTITIES, { run }).source({ limit: 9, offset: 0 });
    const limit = { maxRows: 9, maxBytes: 1_000, measure: () => 1 };
    expect((await source.next(limit)).rows).toHaveLength(2);
    const pull = source.next(limit).catch((error: unknown) => error);
    const closed = source.close();
    expect(await pull).toMatchObject({ kind: "cancelled" });
    expect(await closed).toEqual({});
    expect(runs.cancel("r")).toBeFalse();
    answer();
  });
});

test("the columns of a later answer come after the first ones, with what the rows before them lack", async () => {
  const rows = [
    { PartitionKey: "p", RowKey: "1", b: 1 },
    { PartitionKey: "p", RowKey: "2", a: "x", b: "y" },
  ];
  const source = await reading(pagedService(rows, { most: 1 })).source({ limit: 9, offset: 0 });
  expect(source.columns).toEqual([
    { name: "PartitionKey", type: "string" },
    { name: "RowKey", type: "string" },
    { name: "b", type: "number" },
  ]);
  const page = await pageOf(source, 9);
  expect(page.newColumns).toEqual([{ name: "a", type: "string" }]);
  expect(page.rows[0]).toHaveLength(3);
  expect(page.rows[1]).toEqual(["p", "2", "y", "x"]);
});
