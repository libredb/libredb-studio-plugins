/** The runs of the editor: pages that go on where the last one ended, notices, and the four orders of a stop. */
import { describe, expect, test } from "bun:test";
import { pumpPage } from "@libredb/provider-sdk/calls";
import { error, type Recorded } from "../helpers/catalog-server";
import { SHOP, snapshots, table } from "../helpers/metadata";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";
import { until } from "../helpers/until";

const MIB = 1_048_576;
const SNAPSHOTS = "snapshots shop.orders";

const withTable = (orders: unknown) => session({ world: { shop: { tables: { orders } } } });

describe("pages", () => {
  const COUNT = 10_000;
  const IDS = Array.from({ length: COUNT }, (_, at) => 999 + COUNT - at);

  /** One page as Studio's host takes it: of `limit` rows, or fewer where they are larger than `maxBytes`. */
  async function page(from: TestSession, limit: number, offset: number, maxBytes: number): Promise<unknown[]> {
    const ctx = callContext();
    const answer = await from.provider.console?.execute?.(
      from.handle,
      { statement: SNAPSHOTS, page: { limit, offset } },
      ctx,
    );
    const [source] = answer?.results ?? [];
    if (source === undefined) throw new Error("expected a result");
    const { rows } = await pumpPage(source, { maxRows: limit, maxBytes, batchMaxBytes: 4 * MIB }, ctx);
    return rows.map((row) => row[1]);
  }

  async function read(from: TestSession, sizeAt: () => number, bytesAt: () => number): Promise<unknown[]> {
    const ids: unknown[] = [];
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another, as "Load more" asks for them.
      const rows = await page(from, sizeAt(), ids.length, bytesAt());
      ids.push(...rows);
      if (rows.length === 0 || ids.length >= COUNT) return ids;
    }
  }

  test.each([[500], [777], [9_999], [10_000], [10_001]])("of %d rows hold each row once, in order", async (size) => {
    const from = await withTable(table(COUNT));
    from.asked();
    expect(
      await read(
        from,
        () => size,
        () => 64 * MIB,
      ),
    ).toEqual(IDS);
    expect(from.asked()).toHaveLength(1);
  });

  test("a last row that a page has no room for stands on the next one", async () => {
    const all = snapshots(3);
    Object.assign(all[0]?.summary ?? {}, { "engine-name": "x".repeat(2_000) });
    const from = await withTable(table(3, { snapshots: all }));
    const first = await page(from, 500, 0, 2_500);
    expect(first).toEqual([1_002, 1_001]);
    expect(await page(from, 500, first.length, 2_500)).toEqual([1_000]);
  });

  test.each([[1], [2], [3], [7]])("of %d rows go on behind each other", async (size) => {
    const from = await withTable(table(60));
    const ids: unknown[] = [];
    while (ids.length < 60) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another.
      ids.push(...(await page(from, size, ids.length, 64 * MIB)));
    }
    expect(ids).toEqual(Array.from({ length: 60 }, (_, at) => 1_059 - at));
    // A page that was full does not say that it was the last, so the next one is asked for and has no row.
    if (60 % size === 0) expect(await page(from, size, 60, 64 * MIB)).toEqual([]);
  });

  test("that end at their size, one row before the end as well, lose none", async () => {
    const from = await withTable(table(COUNT));
    // A row is about 700 bytes, so many pages end at their size and not at their rows.
    let seed = 42;
    const random = (most: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return 1 + (seed % most);
    };
    for (let time = 0; time < 10; time += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one reading after another, each from its start.
      const ids = await read(
        from,
        () => 500 + random(3_000),
        () => 100_000 + random(1_000_000),
      );
      expect(ids).toEqual(IDS);
    }
    expect((await page(from, 9_999, 0, 64 * MIB)).length).toBe(9_999);
    expect(await page(from, 500, 9_999, 64 * MIB)).toEqual([1_000]);
  }, 30_000);

  test("of a result that was let go are refused, and nothing is read again", async () => {
    const from = await withTable(table(10));
    from.asked();
    expect(await refusalOf(page(from, 5, 5, MIB))).toMatchObject({ kind: "offset-unsupported" });
    expect(from.asked()).toEqual([]);
  });

  test("have no row more than was asked for, however long they are read", async () => {
    const from = await withTable(table(10));
    const { rows } = await from.run(SNAPSHOTS, { limit: 3, offset: 0 });
    const next = await from.run(SNAPSHOTS, { limit: 4, offset: 3 });
    expect([...rows, ...next.rows].map((row) => row.snapshot_id)).toEqual([
      1_009, 1_008, 1_007, 1_006, 1_005, 1_004, 1_003,
    ]);
  });

  test("the count is told with a first page that is whole, and not with a part", async () => {
    const from = await withTable(table(10));
    expect((await from.run(SNAPSHOTS)).end).toEqual({ rowCount: 10 });
    expect((await from.run(SNAPSHOTS, { limit: 5, offset: 0 })).end).toEqual({});
  });
});

describe("what is told beside the rows", () => {
  test("a value that is cut, once for a page", async () => {
    const long = { comment: "x".repeat(300_000) };
    const { rows, notices } = await (await withTable(table(1, { properties: long }))).run("describe shop.orders");
    expect(rows.at(-1)).toMatchObject({ value: "x".repeat(262_144) });
    expect(notices).toEqual(["Values were cut at 262,144 characters."]);
  });

  test("older snapshots that are gone, and where the history goes no further", async () => {
    const all = snapshots(4);
    const from = await withTable(table(4, { snapshots: all.slice(2), "snapshot-log": [all[0], ...all.slice(2)] }));
    expect((await from.run(SNAPSHOTS)).notices).toEqual([
      "Older snapshots are not in this table's metadata: they have expired, or the catalog keeps the history itself, as Nessie does in its commits.",
    ]);
    const { rows } = await from.run("history shop.orders");
    expect(rows.map(({ snapshot_id, is_current_ancestor }) => [snapshot_id, is_current_ancestor])).toEqual([
      [1_003, true],
      [1_002, true],
      [1_000, null],
    ]);
  });

  test("a summary's member that is withheld", async () => {
    const [first] = snapshots(1);
    const one = { ...first, summary: { operation: "append", "my.token": "planted" }, "manifest-list": "s3://a:b@c/d" };
    const { rows, notices } = await (await withTable(table(1, { snapshots: [one] }))).run(SNAPSHOTS);
    expect(rows[0]).toMatchObject({
      summary: { operation: "append", "my.token": "(withheld)" },
      manifest_list: "(withheld)",
    });
    expect(notices).toHaveLength(2);
  });

  test("a table without a branch, a partitioning or a property", async () => {
    const bare = table(0, { "partition-specs": [{ "spec-id": 0, fields: [] }], properties: {} });
    const from = await withTable(bare);
    for (const [statement, notice] of [
      ["list-refs shop.orders", "This table has no branch and no tag."],
      ["list-refs --type tag shop.orders", "This table has no tag."],
      ["spec shop.orders", "This table is not partitioned."],
      ["properties get table shop.orders", "It has no properties."],
      ["history shop.orders", "This table has no snapshot: nothing was written to it yet."],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { rows, notices } = await from.run(statement);
      expect([statement, rows, notices]).toEqual([statement, [], [notice]]);
    }
  });

  test("a namespace whose properties the catalog does not state", async () => {
    const one = await session({ take: () => ({ body: { namespace: ["shop"], properties: null } }) });
    const described = await one.run("describe --entity namespace shop");
    expect(described.rows.map(({ property }) => property)).toEqual(["kind", "name"]);
    const { rows, notices } = await one.run("properties get namespace shop");
    expect([rows, notices]).toEqual([[], ["This catalog states no properties of a namespace."]]);
  });

  test("a list without the views a catalog does not list, and one that ended at its bound", async () => {
    const noViews = ({ path }: Recorded) =>
      path.endsWith("/views") ? error(404, "NotFoundException", "no") : undefined;
    const one = await session({ take: noViews });
    const { rows, notices, end } = await one.run("list shop");
    expect([rows.length, notices, end]).toEqual([3, ["This catalog does not list views."], {}]);
    expect(await refusalOf(one.run("list-views shop"))).toMatchObject({ message: "This catalog does not list views." });
    const names = Array.from({ length: 10_001 }, (_, at) => [`n${at}`]);
    one.server.take = () => ({ body: { namespaces: names } });
    const all = await one.run("list", { unlimited: true });
    expect([all.rows.length, all.notices, all.end]).toEqual([10_000, ["The first 10,000 names are shown."], {}]);
  });

  test("a list of a namespace that is not there, which a catalog may answer without a name", async () => {
    const one = await session({
      take: ({ path }) =>
        /\/(?:tables|views|namespaces)$/.test(path)
          ? { body: { identifiers: [], namespaces: [] } }
          : error(404, "NoSuchNamespaceException", "gone"),
    });
    for (const statement of ["list none", "list-views none"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await refusalOf(one.run(statement))).toEqual({
        kind: "query",
        message: "The namespace none does not exist, or this sign-in may not see it.",
      });
    }
    one.server.take = undefined;
    one.server.world = {};
    expect((await one.run("list")).notices).toEqual(["The catalog shows no namespace to this sign-in."]);
  });
});

test("two snapshots of one id are two rows, and a table that is listed twice is one", async () => {
  const twice = table(2);
  const [first] = twice.metadata.snapshots;
  const from = await withTable({ ...twice, metadata: { ...twice.metadata, snapshots: [first, first] } });
  expect((await from.run(SNAPSHOTS)).rows.map((row) => row.snapshot_id)).toEqual([1_000, 1_000]);
  from.server.take = ({ path }) => {
    const identifiers = Array.from({ length: 2 }, () => ({ namespace: ["shop"], name: "orders" }));
    return path.endsWith("/tables") ? { body: { identifiers } } : undefined;
  };
  expect((await from.run("list shop")).rows).toEqual([{ kind: "table", name: "shop.orders" }]);
});

describe("a stop", () => {
  const CANCELLED = { kind: "cancelled", message: "The request was cancelled." };

  async function held() {
    const from = await session({ world: SHOP, take: () => null });
    from.asked();
    const caller = new AbortController();
    const run = refusalOf(from.run(SNAPSHOTS, undefined, "one", caller.signal));
    await until(() => from.server.requests.at(-1)?.path.endsWith("/orders") === true);
    const cancel = () => from.provider.console?.cancel?.(from.handle, { runId: "one" }, callContext());
    return { from, run, cancel, abort: () => caller.abort() };
  }

  test.each([
    ["a cancel", ["cancel"]],
    ["the caller's going", ["abort"]],
    ["a cancel and then the caller's going", ["cancel", "abort"]],
    ["the caller's going and then a cancel", ["abort", "cancel"]],
  ] as const)("by %s ends the run, and its request", async (_, order) => {
    const one = await held();
    for (const step of order) {
      // oxlint-disable-next-line no-await-in-loop -- the order is what is tested.
      await one[step]();
    }
    expect(await one.run).toMatchObject(CANCELLED);
    await until(() => one.from.server.sockets.open === 0 || one.from.server.requests.length === 3);
    expect(await one.cancel()).toEqual({ cancelled: false });
    one.from.server.take = undefined;
    expect((await one.from.run(SNAPSHOTS, undefined, "one")).rows).toHaveLength(3);
  });

  test("leaves a run of another name alone, and no name runs twice", async () => {
    const one = await held();
    expect(await refusalOf(one.from.run("list", undefined, "one"))).toMatchObject({ kind: "refused-before-send" });
    expect(await one.from.provider.console?.cancel?.(one.from.handle, { runId: "two" }, callContext())).toEqual({
      cancelled: false,
    });
    one.abort();
    await one.run;
  });
});

test("the answers of one run are bounded together", async () => {
  const one = await session({ total: { mib: 64, parts: 20 } });
  expect(await refusalOf(one.run("list shop"))).toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call hold more than 20 values together, the most it may take.",
  });
});
