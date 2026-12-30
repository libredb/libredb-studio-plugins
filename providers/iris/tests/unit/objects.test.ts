/** The tree: which schemas and objects are shown, what of a relation is read, and the bounds of a listing. */
import { describe, expect, test } from "bun:test";
import type { TreeAnswer, TreeRequest } from "@libredb/provider-sdk/calls";
import { Numeral } from "../../src/answer";
import type { Ask, Row } from "../../src/ask";
import { kindOf, readTree } from "../../src/objects";
import { catalogAnswer } from "../helpers/catalog";

const NUMBER = /(?:INT|NUMERIC)/;
interface Asked {
  readonly sql: string;
  readonly parameters: readonly string[];
  readonly max: number;
}

/** Answers from the double's catalog, or from `given` for a question that holds its key. */
function asks(given: Readonly<Record<string, readonly Row[]>> = {}) {
  const asked: Asked[] = [];
  const ask: Ask = async (sql, parameters, max) => {
    asked.push({ sql, parameters, max });
    const own = Object.entries(given).find(([part]) => sql.includes(part));
    if (own !== undefined) return own[1].slice(0, max);
    const table = catalogAnswer({ sql, parameters } as never);
    if (table === undefined) throw new Error(`not a question of the catalog: ${sql}`);
    const { columns, rows } = table;
    return rows
      .slice(0, max)
      .map((row) => row.map((cell, at) => (NUMBER.test(columns[at] ?? "") ? new Numeral(cell ?? "0") : (cell ?? ""))));
  };
  const read = <T extends TreeRequest>(request: T, namespace = "USER") => readTree(ask, namespace, request);
  return { asked, read };
}

const refused = (work: Promise<TreeAnswer>): Promise<{ readonly kind: string; readonly message: string }> =>
  work.then(
    () => {
      throw new Error("not refused");
    },
    (error: unknown) => error as { kind: string; message: string },
  );

describe("the schemas", () => {
  test("are those with a table or a routine, without the server's own", async () => {
    const { read } = asks();
    expect(await read({ action: "containers" })).toEqual({
      containers: ["Shop", "Tools"].map((name) => ({ path: [name], name, level: 0 })),
    });
  });

  test("the namespace of the system has the server's own", async () => {
    const answer = await asks().read({ action: "containers" }, "%SYS");
    expect(answer).toMatchObject({ containers: [{ name: "%Dictionary" }, { name: "Shop" }, { name: "Tools" }] });
  });

  test("the server's own are left out by their names, in any case", async () => {
    const { read } = asks({
      "%EXACT(TABLE_SCHEMA)": [["IRIS_Shard"], ["%Library"], ["Information_Schema"], ["IRIS_SHARDS"]],
      "%EXACT(ROUTINE_SCHEMA)": [],
    });
    expect(await read({ action: "containers" })).toMatchObject({ containers: [{ name: "IRIS_SHARDS" }] });
  });

  test("one that is written in two ways is one, and SQLUser is the default", async () => {
    const { read } = asks({
      "%EXACT(TABLE_SCHEMA)": [["SQLUser"], ["App"]],
      "%EXACT(ROUTINE_SCHEMA)": [["SQLUSER"], [""]],
    });
    expect(await read({ action: "containers" })).toEqual({
      containers: [
        { path: ["App"], name: "App", level: 0 },
        { path: ["SQLUser"], name: "SQLUser", level: 0, isSessionDefault: true },
      ],
    });
  });

  test("more than the tree reads are refused whole", async () => {
    const many = Array.from({ length: 10_001 }, (_, at) => [`s${at}`]);
    expect(await refused(asks({ "%EXACT(TABLE_SCHEMA)": many }).read({ action: "containers" }))).toMatchObject({
      kind: "byte-budget-refusal",
      message: expect.stringContaining("more than 10,000"),
    });
  });
});

describe("the objects of a schema", () => {
  const container = ["Shop"];

  test("are counted by kind, without the routine each table brings", async () => {
    expect(await asks().read({ action: "count", container })).toEqual({
      counts: {
        table: { count: 3 },
        view: { count: 1 },
        procedure: { count: 1 },
        function: { count: 1 },
        trigger: { count: 2 },
      },
    });
  });

  test("are listed by kind, a trigger under its table", async () => {
    const { read } = asks();
    const names = async (kind: string) => {
      const answer = await read({ action: "list", container, kind });
      return "objects" in answer ? answer.objects.map(({ path }) => path.slice(1).join("/")) : [];
    };
    expect(await names("table")).toEqual(["Item", "Line", "odd name"]);
    expect(await names("view")).toEqual(["Open"]);
    expect(await names("procedure")).toEqual(["Old_Extent"]);
    expect(await names("function")).toEqual(["Total"]);
    expect(await names("trigger")).toEqual(["Item/Log", "Line/Log"]);
  });

  test("the tables are asked for only where a routine may be one of theirs", async () => {
    const { asked, read } = asks();
    await read({ action: "list", container: ["Tools"], kind: "function" });
    expect(asked).toHaveLength(1);
  });

  test("a schema's name goes beside the question, and one no schema can have is not sent", async () => {
    const { asked, read } = asks();
    await read({ action: "list", container: ["x' OR 1=1"], kind: "table" });
    expect(asked[0]?.parameters).toEqual(["x' OR 1=1"]);
    expect(asked[0]?.sql).not.toContain("1=1");
    expect((await refused(read({ action: "count", container: ["a\nb"] }))).message).toContain("not a name");
    expect((await refused(read({ action: "count", container: ["a", "b"] }))).message).toContain("does not exist");
    expect(() => kindOf("index")).toThrow("no kind of the manifest");
  });
});

const ITEM = {
  path: ["Shop", "Item"],
  columns: [
    { name: "id", type: "integer", nullable: false, isPrimary: true },
    { name: "name", type: "varchar(50)", nullable: true, isPrimary: false, defaultValue: "'none'" },
    { name: "price", type: "numeric(18,2)", nullable: true, isPrimary: false, defaultValue: "0" },
    { name: "extra", type: "varchar(50)", nullable: true, isPrimary: false, defaultValue: '{"a": 1.50}' },
  ],
  indexes: [
    { name: "ITEMPKEY1", columns: ["id"], unique: true, constraint: "primary-key" as const },
    { name: "byName", columns: ["name", "price"], unique: false },
  ],
  foreignKeys: [],
};

describe("the details", () => {
  test("of a table are its columns, its indexes and what it refers to", async () => {
    const { asked, read } = asks();
    expect(await read({ action: "describe", path: ["Shop", "Item"], kind: "table" })).toEqual({ detail: ITEM });
    expect(asked.map(({ parameters }) => parameters)).toEqual(Array(3).fill(["Shop", "Item"]));
    expect(await read({ action: "describe", path: ["shop", "line"], kind: "table" })).toMatchObject({
      detail: {
        foreignKeys: [
          { columnName: "item", referencedTable: "Item", referencedPath: ["Shop", "Item"], referencedColumn: "id" },
          {
            columnName: "code",
            referencedTable: "Tools.Codes",
            referencedPath: ["Tools", "Codes"],
            referencedColumn: "code",
          },
        ],
      },
    });
  });

  test("the type of a number has its digits where the server names them, and none behind the point where it does not", async () => {
    const column = (name: string, type: string, precision: string, scale: string) =>
      ["T", name, type, "", precision, scale, "YES", "NO", ""] as const;
    const { read } = asks({
      "INFORMATION_SCHEMA.COLUMNS": [
        column("a", "numeric", "15", ""),
        column("b", "decimal", "9", "0"),
        column("c", "numeric", "", ""),
        column("d", "double", "15", ""),
      ],
    });
    const answer = await read({ action: "describe", path: ["S", "T"], kind: "table" });
    expect(answer).toMatchObject({
      detail: { columns: ["numeric(15,0)", "decimal(9,0)", "numeric", "double"].map((type) => ({ type })) },
    });
  });

  test("of a table that is not there are a refusal, and of a routine nothing", async () => {
    const { read } = asks();
    expect(await refused(read({ action: "describe", path: ["Shop", "None"], kind: "table" }))).toMatchObject({
      kind: "query",
    });
    expect(await read({ action: "describe", path: ["Shop", "Total"], kind: "function" })).toEqual({
      detail: { path: ["Shop", "Total"], columns: [], indexes: [], foreignKeys: [] },
    });
  });

  test("of a whole schema are read at once, and a limit is told", async () => {
    const { asked, read } = asks();
    const container = ["Shop"];
    const answer = await read({ action: "describeMany", container, kind: "table" });
    expect(answer).toMatchObject({
      details: [ITEM, { path: ["Shop", "Line"] }, { path: ["Shop", "odd name"], columns: [] }],
    });
    expect(asked).toHaveLength(4);
    expect(await read({ action: "describeMany", container, kind: "table", limit: 1 })).toEqual({
      details: [ITEM],
      truncated: { limit: 1, reason: "Only the first 1 of 3 were read." },
    });
    expect(await read({ action: "describeMany", container, kind: "function" })).toMatchObject({
      details: [{ path: ["Shop", "Total"], columns: [] }],
    });
  });
});
