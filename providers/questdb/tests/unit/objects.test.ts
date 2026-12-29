/** The tree over what each version was captured to answer, and over answers a server can give and this one did not. */
import { describe, expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { countObjects, describeAll, describeOne, kindOf, listObjects } from "../../src/objects";
import { captured, scripted, VERSIONS } from "../helpers/captures";

const replay =
  (version: string): Send =>
  async ({ sql = "" }) => ({ body: JSON.parse(captured(version, sql).text), bytes: 1 });

const LISTED = ["table_name", "table_type", "table_row_count", "table_suspended"];
const refused = (status = 400) => new QuestdbError("query", "It does not exist.", { status });

describe.each(VERSIONS)("QuestDB %s", (version) => {
  const live = version === "10.4.0";

  test("counts and lists each kind, with its rows and the state of one that is not well", async () => {
    const send = replay(version);
    expect(await countObjects(send)).toEqual({
      table: { count: 7 },
      view: { count: 2 },
      materialized_view: { count: 1 },
      live_view: { count: live ? 1 : 0 },
    });
    expect(await listObjects(send, "table")).toContainEqual({
      path: ["trades"],
      name: "trades",
      kind: "table",
      rowCount: 10_000,
    });
    const views = await listObjects(send, "view");
    expect(views).toEqual([
      { path: ["broken"], name: "broken", kind: "view", status: "invalid" },
      { path: ["btc"], name: "btc", kind: "view" },
    ]);
    // What is well has no state, whichever word the server has for it.
    const lv = { path: ["lv"], name: "lv", kind: "live_view", rowCount: 10_000 };
    expect(await listObjects(send, "live_view")).toEqual(live ? [lv] : []);
  });

  test("describes columns and the index a column has", async () => {
    const { columns, indexes, foreignKeys } = await describeOne(replay(version), ["trades"]);
    expect(columns.map(({ name, type, nullable, isPrimary }) => [name, type, nullable, isPrimary])).toEqual([
      ["symbol", "SYMBOL", true, false],
      ["side", "SYMBOL", true, false],
      ["price", "DOUBLE", true, false],
      ["amount", "DOUBLE", true, false],
      ["timestamp", "TIMESTAMP", false, false],
    ]);
    expect([indexes, foreignKeys]).toEqual([[{ name: "symbol", columns: ["symbol"], unique: false }], []]);
    const types = await describeOne(replay(version), ["types"]);
    expect(types.columns.filter(({ nullable }) => !nullable).map(({ name }) => name)).toEqual(["b", "by", "sh"]);
  });

  test("describes every table of a kind", async () => {
    const { details, truncated } = await describeAll(replay(version), { kind: "table" });
    expect([details.length, truncated]).toEqual([7, undefined]);
  });
});

test("a row of another shape or kind is no object, and a suspended table says so", async () => {
  const { send } = scripted(() => ({
    columns: LISTED,
    rows: [
      ["a", "T", null, true],
      ["b", "X", 1, false],
      [7, "T", 1, false],
    ],
  }));
  expect(await listObjects(send, "table")).toEqual([{ path: ["a"], name: "a", kind: "table", status: "suspended" }]);
  expect(await countObjects(send)).toMatchObject({ table: { count: 1 }, view: { count: 0 } });
});

test("a view's own state goes before that of its table, and a server that does not say leaves it out", async () => {
  const states = async (say: Send) =>
    listObjects(
      async (request) =>
        request.sql?.includes("FROM tables()") === true
          ? scripted(() => ({ columns: LISTED, rows: [["m", "M", "5", true]] })).send(request)
          : say(request),
      "materialized_view",
    );
  const invalid = scripted(() => ({ columns: ["view_name", "view_status"], rows: [["m", "invalid"]] }));
  expect(await states(invalid.send)).toMatchObject([{ rowCount: 5, status: "invalid" }]);
  expect(await states(() => Promise.reject(refused()))).toMatchObject([{ status: "suspended" }]);
  await expect(states(() => Promise.reject(new QuestdbError("connection", "Gone.")))).rejects.toThrow("Gone.");
});

test("a list without one of a kind asks nothing about its state", async () => {
  const { send, asked } = scripted(() => ({ columns: LISTED, rows: [["a", "T", 1, false]] }));
  expect(await listObjects(send, "live_view")).toEqual([]);
  expect(asked).toHaveLength(1);
});

test("a server of too many tables is told as one", async () => {
  const rows = Array.from({ length: 10_001 }, (_, at) => [`t${at}`, "T", 1, false]);
  const { send } = scripted(() => ({ columns: LISTED, rows }));
  const unavailable = "This server has more than 10,000 tables and views, more than the tree lists.";
  expect(await countObjects(send)).toMatchObject({ table: { unavailable }, live_view: { unavailable } });
  await expect(listObjects(send, "table")).rejects.toThrow(unavailable);
  await expect(countObjects(() => Promise.reject(refused()))).rejects.toThrow("It does not exist.");
  const wide = scripted(() => ({ columns: ["column", "type"], rows: rows.map(([name]) => [name, "INT"]) }));
  await expect(describeOne(wide.send, ["t"])).rejects.toThrow("more than 10,000 columns");
});

describe("the columns of many tables", () => {
  const many = (fails: (sql: string) => Error | undefined) => {
    let [running, most] = [0, 0];
    const send: Send = async (request) => {
      const { sql = "" } = request;
      const error = fails(sql);
      if (error !== undefined) throw error;
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      const list = sql.includes("FROM tables()");
      const rows = list ? Array.from({ length: 300 }, (_, at) => [`t${at}`, "T", 1, false]) : [["a", "INT"]];
      return scripted(() => ({ columns: list ? LISTED : ["column", "type"], rows })).send(request);
    };
    return { send, most: () => most };
  };

  test("are read for the first 200 or as many as asked for, a few at a time and in order", async () => {
    const { send, most } = many(() => undefined);
    const { details, truncated } = await describeAll(send, { kind: "table" });
    expect(details.map(({ path: [name] }) => name)).toEqual(Array.from({ length: 200 }, (_, at) => `t${at}`));
    expect(truncated).toEqual({ limit: 200, reason: "Only the first 200 were read." });
    expect(most()).toBeLessThanOrEqual(4);
    expect((await describeAll(send, { kind: "table", limit: 3 })).details).toHaveLength(3);
  });

  test("are told as read so far where the answers pass their total, and refused where none was read", async () => {
    const { send } = many(() => undefined);
    let asked = 0;
    const heavy =
      (mib: number): Send =>
      async (request) => {
        asked += 1;
        const { body } = await send(request);
        return { body, bytes: request.sql?.includes("FROM tables()") === true ? 1 : mib * 1_048_576 };
      };
    const { details, truncated } = await describeAll(withinTotal(heavy(1)), { kind: "table" });
    expect(details).toHaveLength(31);
    expect(truncated).toEqual({
      limit: 31,
      reason:
        "Only 31 were read. The answers to this call are larger than 32 MiB together, the most one call may take.",
    });
    // Nothing is asked once the total is passed, beside what was out by then.
    expect(asked).toBeLessThanOrEqual(1 + 32 + 3);
    await expect(describeAll(withinTotal(heavy(33)), { kind: "table" })).rejects.toThrow("larger than 32 MiB together");
  });

  test("leave out one that was dropped, and are refused where every one is or where the connection fails", async () => {
    const one = many((sql) => (sql.includes("('t1')") ? refused() : undefined));
    expect((await describeAll(one.send, { kind: "table", limit: 3 })).details.map(({ path }) => path)).toEqual([
      ["t0"],
      ["t2"],
    ]);
    const all = many((sql) => (sql.includes("table_columns") ? refused() : undefined));
    await expect(describeAll(all.send, { kind: "table", limit: 3 })).rejects.toThrow("It does not exist.");
    const lost = many((sql) => (sql.includes("('t1')") ? new QuestdbError("connection", "Gone.") : undefined));
    await expect(describeAll(lost.send, { kind: "table", limit: 3 })).rejects.toThrow("Gone.");
  });
});

test("a kind the manifest does not state is a defect", () => {
  expect(kindOf("live_view")).toBe("live_view");
  expect(() => kindOf("toString")).toThrow(TypeError);
});
