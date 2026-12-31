/** The tree over what the server's views say, and the bounds of what it lists. */
import { describe, expect, test } from "bun:test";
import { ExasolError } from "../../src/errors";
import { nameValue } from "../../src/names";
import { countObjects, countOf, describeAll, describeOne, listContainers, listObjects } from "../../src/objects";
import type { Row } from "../../src/reads";
import { scripted } from "../helpers/read";

const REFUSED = new ExasolError("permission", "This user may not do that.", "42500");
const many = (count: number, row: (at: number) => Row): readonly Row[] =>
  Array.from({ length: count }, (_, at) => row(at));

describe("the schemas", () => {
  const of = (schema: string | undefined, ...names: readonly unknown[]) =>
    listContainers(scripted({ EXA_ALL_SCHEMAS: names.map((name) => [name]) }).read, schema).then(({ containers }) =>
      containers.map(({ name, isSessionDefault }) => (isSessionDefault === true ? `${name} *` : name)),
    );

  test("are listed, the connection's own marked as the server finds it", async () => {
    expect(await of(undefined, "A", "B")).toEqual(["A", "B"]);
    expect(await of("sales", "SALES", "X")).toEqual(["SALES *", "X"]);
    expect(await of("sales", "SALES", "sales")).toEqual(["SALES", "sales *"]);
    expect(await of("a.b 'c\"", "a.b 'c\"")).toEqual(["a.b 'c\" *"]);
  });

  test("of a name the server cannot have are left out, and too many are refused", async () => {
    expect(await of(undefined, "A", null, "a\u0000b", "", "x".repeat(129), "a\tb\n")).toEqual(["A", "a\tb\n"]);
    const tooMany = scripted({ EXA_ALL_SCHEMAS: many(10_001, (at) => [`S${at}`]) });
    await expect(listContainers(tooMany.read, undefined)).rejects.toThrow("more than 10,000 schemas");
  });
});

test("the counts are of what the schema holds, by the server's words", async () => {
  const { read, asked } = scripted({
    EXA_ALL_OBJECTS: [
      ["TABLE", 12_345],
      ["SCRIPT", 2],
      ["CONNECTION", 1],
    ],
  });
  expect(await countObjects(read, ["O'HARA"])).toEqual({
    table: { count: 12_345 },
    view: { count: 0 },
    function: { count: 0 },
    script: { count: 2 },
  });
  expect(asked).toEqual([
    "SELECT OBJECT_TYPE, COUNT(*) FROM SYS.EXA_ALL_OBJECTS WHERE ROOT_NAME = 'O''HARA' GROUP BY OBJECT_TYPE",
  ]);
});

describe("the objects of a kind", () => {
  test("have their rows and bytes, or what a script is", async () => {
    const { read, asked } = scripted({
      EXA_ALL_TABLES: [
        ["ORDERS", 7, 4_096],
        ["we.ird \"q'", "36893488147419103232", null],
      ],
      EXA_ALL_SCRIPTS: [
        ["LOAD", "SCRIPTING", "LUA"],
        ["OLD", null, ""],
      ],
      EXA_ALL_VIEWS: [["V"]],
    });
    expect(await listObjects(read, ["S"], "table")).toEqual([
      { path: ["S", "ORDERS"], name: "ORDERS", kind: "table", rowCount: 7, sizeBytes: 4_096 },
      { path: ["S", "we.ird \"q'"], name: "we.ird \"q'", kind: "table", rowCount: 36_893_488_147_419_103_232 },
    ]);
    expect(await listObjects(read, ["S"], "script")).toEqual([
      { path: ["S", "LOAD"], name: "LOAD", kind: "script", status: "SCRIPTING, LUA" },
      { path: ["S", "OLD"], name: "OLD", kind: "script" },
    ]);
    expect(await listObjects(read, ["S"], "view")).toEqual([{ path: ["S", "V"], name: "V", kind: "view" }]);
    expect(asked.every((sql) => / FROM SYS\.EXA_ALL_/.test(sql) && sql.endsWith(" ORDER BY 1 LIMIT 10001"))).toBe(true);
  });

  test("are ten thousand at the most", async () => {
    const tables = (count: number) => scripted({ EXA_ALL_TABLES: many(count, (at) => [`T${at}`, 0, 0]) }).read;
    expect(await listObjects(tables(10_000), ["S"], "table")).toHaveLength(10_000);
    await expect(listObjects(tables(10_001), ["S"], "table")).rejects.toThrow("more than 10,000 tables");
  });
});

describe("a table", () => {
  const ANSWERS = {
    EXA_ALL_COLUMNS: [
      ["CHILD", "ID", "DECIMAL(18,0)", false, null],
      ["CHILD", "A", "VARCHAR(20) UTF8", true, "'x'"],
      ["CHILD", "B", "TIMESTAMP(3) WITH LOCAL TIME ZONE", null, ""],
    ],
    EXA_ALL_CONSTRAINT_COLUMNS: [
      ["CHILD", "FOREIGN KEY", "A", "P.X", "PARENT", "PA"],
      ["CHILD", "FOREIGN KEY", "B", "P.X", "PARENT", "PB"],
      ["CHILD", "PRIMARY KEY", "ID", null, null, null],
    ],
  } as const;

  test("has its columns and keys, and no index, since the server gives them no name", async () => {
    const { read, asked } = scripted(ANSWERS);
    expect(await describeOne(read, ["S", "CHILD"], "table")).toEqual({
      path: ["S", "CHILD"],
      columns: [
        { name: "ID", type: "DECIMAL(18,0)", nullable: false, isPrimary: true },
        { name: "A", type: "VARCHAR(20) UTF8", nullable: true, isPrimary: false, defaultExpression: "'x'" },
        { name: "B", type: "TIMESTAMP(3) WITH LOCAL TIME ZONE", nullable: true, isPrimary: false },
      ],
      indexes: [],
      foreignKeys: [
        { columnName: "A", referencedTable: "P.X.PARENT", referencedPath: ["P.X", "PARENT"], referencedColumn: "PA" },
        { columnName: "B", referencedTable: "P.X.PARENT", referencedPath: ["P.X", "PARENT"], referencedColumn: "PB" },
      ],
    });
    expect(asked).toHaveLength(2);
    expect(asked.join()).toContain("COLUMN_SCHEMA = 'S' AND COLUMN_TABLE IN ('CHILD')");
  });

  test("that is gone is told as one", async () => {
    await expect(describeOne(scripted({}).read, ["S", "GONE"], "table")).rejects.toThrow("refresh the tree");
  });

  test("among others is read with them, in two statements for all", async () => {
    const { read, asked } = scripted({ ...ANSWERS, EXA_ALL_TABLES: [["CHILD"], ["DROPPED"], ["LAST"]] });
    const batch = await describeAll(read, { container: ["S"], kind: "table", limit: 2 });
    expect(batch.details.map(({ path }) => path)).toEqual([["S", "CHILD"]]);
    expect(batch.truncated).toEqual({ limit: 2, reason: "Only the first 2 were read." });
    expect(asked).toHaveLength(3);
    expect(asked[1]).toContain("IN ('CHILD', 'DROPPED')");
  });

  test("is one of two hundred at the most, and none is asked for where there is none", async () => {
    const { read, asked } = scripted({ EXA_ALL_TABLES: many(500, (at) => [`T${at}`]) });
    const batch = await describeAll(read, { container: ["S"], kind: "table", limit: 10_000 });
    expect(batch.truncated?.limit).toBe(200);
    expect(asked[1]!.match(/'T\d+'/g)).toHaveLength(200);
    const empty = scripted({});
    expect(await describeAll(empty.read, { container: ["S"], kind: "view" })).toEqual({ details: [] });
    expect(empty.asked).toHaveLength(1);
  });

  test("with more columns than one call reads is not shown in part", async () => {
    const { read } = scripted({ EXA_ALL_COLUMNS: many(50_001, (at) => ["T", `C${at}`, "DATE", true, null]) });
    await expect(describeOne(read, ["S", "T"], "table")).rejects.toThrow("more than 50,000 columns");
  });
});

describe("what the tree does not hold", () => {
  test("is refused before anything is sent", async () => {
    const { read, asked } = scripted({});
    for (const call of [
      () => countObjects(read, []),
      () => countObjects(read, ["S", "T"]),
      () => countObjects(read, ["a\0b"]),
      () => listObjects(read, ["S"], "index"),
      () => describeOne(read, ["S"], "table"),
      () => describeOne(read, ["S", "T", "C"], "table"),
      () => describeOne(read, ["S", "F"], "function"),
      () => describeAll(read, { container: ["S"], kind: "script" }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const refusal = await call().catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        kind: "refused-before-send",
        message: expect.stringMatching(/Nothing was sent\.$/),
      });
    }
    expect(asked).toEqual([]);
  });
});

test("a refusal of the server's is the answer", async () => {
  await expect(countObjects(scripted({ EXA_ALL_OBJECTS: REFUSED }).read, ["S"])).rejects.toBe(REFUSED);
});

test("a name is a value with its quotes doubled, of at most 128 characters", () => {
  expect(nameValue("a'b\"c.d")).toBe("'a''b\"c.d'");
  expect(nameValue("a\tb\n")).toBe("'a\tb\n'");
  expect(nameValue("\u{1F600}".repeat(128))).toHaveLength(258);
  for (const name of ["", "x".repeat(129), "a\0b"]) expect(() => nameValue(name)).toThrow("1 to 128 characters");
});

test("a count is a whole number, however large", () => {
  expect([0, "12", "9007199254740993"].map(countOf)).toEqual([0, 12, 9_007_199_254_740_992]);
  expect([null, "", "1.5", -1, "x", undefined, Number.NaN].map(countOf)).toEqual(Array(7).fill(undefined));
});
