/** The tree's bounds and the names it asks with. What each version answers is read in the captures (captured.test.ts). */
import { describe, expect, test } from "bun:test";
import { TotalPassedError } from "../../src/answer-total";
import { countObjects, describeAll, describeOne, kindOf, listObjects, listSchemas } from "../../src/objects";
import { scripted } from "../helpers/captures";

const named = (count: number, prefix = "t"): string[] =>
  Array.from({ length: count }, (_, at) => `${prefix}${String(at).padStart(6, "0")}`);
const COLUMNS = ["t text", "name text", "type text", "nullable text", "fallback text", "made text"];
const KEYS = ["t text", "k text", "name text"];

/** Answers a listing with `tables` and a description with `perTable` columns of each table asked for. */
function schemaOf(tables: readonly string[], perTable: number, key: readonly string[] = []) {
  return scripted((sql, args) => {
    if (sql.includes("information_schema.tables")) {
      return [["name text", "closed boolean"], tables.map((name) => [name, name === "shut"])];
    }
    const tablesAsked = args?.[1] as readonly string[];
    const asked = tablesAsked.flatMap((table) =>
      named(perTable, "c").map((column) => [table, column, "integer", "YES", null, null]),
    );
    const limit = Number(/LIMIT (\d+)$/.exec(sql)?.[1]);
    return sql.includes("key_column_usage")
      ? [KEYS, tablesAsked.flatMap((table) => key.map((column) => [table, "pk", column]))]
      : [COLUMNS, asked.slice(0, limit)];
  });
}

describe("the schemas", () => {
  test("are those of the server and of the tables this user has, with the one of the connection marked", async () => {
    const { send } = scripted(() => [["name text"], [["doc"], ["sys"]]]);
    expect(await listSchemas(send, "sys")).toEqual([
      { path: ["doc"], name: "doc", level: 0, isSessionDefault: false },
      { path: ["sys"], name: "sys", level: 0, isSessionDefault: true },
    ]);
  });

  test("are refused above 5,000, and no part of them is shown as all", async () => {
    const answering = (count: number) => scripted(() => [["name text"], named(count).map((name) => [name])]).send;
    expect(await listSchemas(answering(5_000), "doc")).toHaveLength(5_000);
    await expect(listSchemas(answering(5_001), "doc")).rejects.toThrow("more than 5,000 schemas");
  });
});

describe("the objects of a schema", () => {
  const counting = (...rows: [string, number][]) => scripted(() => [["kind text", "n bigint"], rows]);

  test("are counted by kind, and one kind above the bound is unavailable alone", async () => {
    const { send, asked } = counting(["BASE TABLE", 10_001], ["VIEW", 10_000], ["SOMETHING", 5]);
    expect(await countObjects(send, "a'b")).toEqual({
      table: { unavailable: "This schema has more than 10,000 tables, more than the tree lists." },
      view: { count: 10_000 },
      foreign_table: { count: 0 },
    });
    expect(asked[0]?.[1]).toEqual(["a'b"]);
  });

  test("are listed by kind with their names as arguments", async () => {
    const { send, asked } = schemaOf(["a", "shut"], 0);
    expect(await listObjects(send, 'x"y', "table")).toEqual([
      { path: ['x"y', "a"], name: "a", kind: "table" },
      { path: ['x"y', "shut"], name: "shut", kind: "table", status: "closed" },
    ]);
    await listObjects(send, "x", "view");
    await listObjects(send, "x", "foreign_table");
    expect(asked.map(([, args]) => args)).toEqual([
      ['x"y', "BASE TABLE"],
      ["x", "VIEW"],
      ["x", "FOREIGN"],
    ]);
  });

  test("are refused above 10,000", async () => {
    expect(await listObjects(schemaOf(named(10_000), 0).send, "doc", "view")).toHaveLength(10_000);
    await expect(listObjects(schemaOf(named(10_001), 0).send, "doc", "view")).rejects.toThrow(
      "This schema has more than 10,000 views, more than the tree lists.",
    );
  });

  test("have no kind beside those of the manifest", () => {
    for (const kind of ["tables", "constructor", ""]) expect(() => kindOf(kind)).toThrow(TypeError);
  });
});

describe("a description", () => {
  test("has the columns, and a key in its order", async () => {
    const { send, asked } = schemaOf([], 3, ["c000002", "c000000"]);
    const detail = await describeOne(send, ["doc", "a"], "table");
    expect(detail.columns.map(({ name, isPrimary, nullable }) => [name, isPrimary, nullable])).toEqual([
      ["c000000", true, true],
      ["c000001", false, true],
      ["c000002", true, true],
    ]);
    expect(detail.indexes).toEqual([
      { name: "pk", columns: ["c000002", "c000000"], unique: true, constraint: "primary-key" },
    ]);
    expect(asked.map(([, args]) => args)).toEqual([
      ["doc", ["a"]],
      ["doc", ["a"]],
    ]);
  });

  test("says what fills a column", async () => {
    const rows = [
      ["a", "x", "integer", true, "7", null],
      ["a", "y", "integer", false, null, "x + 1"],
      ["a", "z", "integer", "NO", "", ""],
    ];
    const { send } = scripted((sql) => (sql.includes("key_column") ? [KEYS, []] : [COLUMNS, rows]));
    const { columns } = await describeOne(send, ["doc", "a"], "table");
    expect(columns.map(({ nullable, defaultExpression }) => [nullable, defaultExpression])).toEqual([
      [true, "7"],
      [false, "GENERATED ALWAYS AS x + 1"],
      [false, undefined],
    ]);
  });

  test("of no column is no table, and a view that is broken", async () => {
    const { send } = schemaOf([], 0);
    await expect(describeOne(send, ["doc", "a"], "table")).rejects.toThrow("or this user has no right to it");
    await expect(describeOne(send, ["doc", "a"], "foreign_table")).rejects.toThrow("no table of this name");
    expect(await describeOne(send, ["doc", "a"], "view")).toMatchObject({ columns: [], indexes: [] });
  });

  test("of more than 100,000 columns is refused", async () => {
    await expect(describeOne(schemaOf([], 100_001).send, ["doc", "a"], "table")).rejects.toThrow(
      "This table has more than 100,000 columns, more than the tree lists.",
    );
  });
});

describe("the descriptions of a kind", () => {
  test("are asked for in groups of 200, up to the caller's bound", async () => {
    const { send, asked } = schemaOf(named(450), 1);
    const all = await describeAll(send, "doc", { kind: "table", limit: 1_000 });
    expect(all.details).toHaveLength(450);
    expect(all.truncated).toBeUndefined();
    expect(asked).toHaveLength(1 + 3 * 2);
    const some = await describeAll(send, "doc", { kind: "table", limit: 3 });
    expect(some).toMatchObject({ truncated: { limit: 3, reason: "Only the first 3 were read." } });
    expect((await describeAll(send, "doc", { kind: "table" })).details).toHaveLength(200);
  });

  test("end before the first table that did not come whole", async () => {
    const answer = await describeAll(schemaOf(named(5), 30_000).send, "doc", { kind: "table" });
    expect(answer.details.map(({ columns }) => columns.length)).toEqual([30_000, 30_000, 30_000]);
    expect(answer.truncated?.reason).toBe("Only the first 3 were read. They have more than 100,000 columns together.");
  });

  test("end where the answers of one call pass their bound, with what was read by then", async () => {
    const { send } = schemaOf(named(450), 1);
    let left = 4;
    const bounded: typeof send = (request) => {
      left -= 1;
      return left < 0 ? Promise.reject(new TotalPassedError()) : send(request);
    };
    const answer = await describeAll(bounded, "doc", { kind: "table", limit: 1_000 });
    expect(answer.details).toHaveLength(200);
    expect(answer.truncated?.reason).toStartWith("Only the first 200 were read. The answers to this call");
    await expect(describeAll(bounded, "doc", { kind: "table" })).rejects.toThrow("The answers to this call");
  });
});
