/** The tree over what both servers answered, and the bounds of what it lists. */
import { describe, expect, test } from "bun:test";
import { TdengineError } from "../../src/errors";
import { countObjects, describeAll, describeOne, listContainers, listObjects } from "../../src/objects";
import type { Read, Row } from "../../src/reads";
import { VERSIONS } from "../helpers/captures";
import { capturedRead } from "../helpers/read";

/** Answers each statement by the first of `answers` whose text it holds. */
function scripted(answers: Readonly<Record<string, readonly Row[] | Error>>): Read & { readonly asked: string[] } {
  const asked: string[] = [];
  const read: Read = async (sql) => {
    asked.push(sql);
    const found = Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
    if (found instanceof Error) throw found;
    return { columns: [], rows: found };
  };
  return Object.assign(read, { asked });
}

describe.each(VERSIONS)("TDengine %s", (version) => {
  const read = capturedRead(version);

  test("every database is a container, the connection's own the default", async () => {
    const { containers } = await listContainers(read, "power");
    expect(containers.map(({ name }) => name)).toEqual([
      "information_schema",
      "micro",
      "nano",
      "odd",
      "performance_schema",
      "power",
      "virt",
    ]);
    expect(containers.filter(({ isSessionDefault }) => isSessionDefault)).toEqual([
      { path: ["power"], name: "power", level: 0, isSessionDefault: true },
    ]);
  });

  test("the objects of a database are listed by kind", async () => {
    const names = async (kind: string) => (await listObjects(read, ["power"], kind)).map(({ name }) => name);
    expect(await names("supertable")).toEqual(["jt", "meters", ...(await names("supertable")).slice(2)]);
    expect(await names("subtable")).toEqual(expect.arrayContaining(["d 1003 x", "d1001", "d1002", "j1"]));
    expect(await names("table")).toContain("plain");
    expect(await names("topic")).toEqual(["tp1"]);
    expect(await listObjects(read, ["virt"], "table")).toEqual([
      { path: ["virt", "vt"], name: "vt", kind: "table", status: "virtual" },
    ]);
  });

  test("a supertable has its tags among its columns and no key", async () => {
    const { columns, indexes, foreignKeys } = await describeOne(read, ["power", "meters"], "supertable");
    expect(columns.map(({ name, type }) => `${name} ${type}`)).toEqual([
      "ts TIMESTAMP",
      "current FLOAT",
      "voltage INT",
      "phase FLOAT",
      "groupid INT TAG",
      "location VARCHAR(24) TAG",
    ]);
    expect(columns.some(({ isPrimary }) => isPrimary)).toBe(false);
    expect(columns.map(({ nullable }) => nullable)).toEqual([false, true, true, true, true, true]);
    expect(indexes).toEqual(expect.arrayContaining([{ name: "idx1", columns: ["location"], unique: false }]));
    expect(foreignKeys).toEqual([]);
  });

  test("a table has its time as the key, with a second column where it has one", async () => {
    const keys = async (name: string, kind: string) =>
      (await describeOne(read, ["power", name], kind)).columns.filter(({ isPrimary }) => isPrimary).map((c) => c.name);
    expect(await keys("d1001", "subtable")).toEqual(["ts"]);
    expect(await keys("plain", "table")).toEqual(["ts", "k"]);
  });

  test("an object that is not there is the server's own word", async () => {
    await expect(describeOne(read, ["power", "nowhere"], "table")).rejects.toThrow("Table does not exist (code 9731)");
  });
});

describe("the bounds", () => {
  const rows = (count: number): Row[] => Array.from({ length: count }, (_, at) => [`t${at}`, "CHILD_TABLE"]);

  test("10,000 objects are listed and one more is refused, a subtable apart", async () => {
    for (const kind of ["supertable", "table", "stream", "topic"]) {
      // oxlint-disable-next-line no-await-in-loop -- one kind after the other.
      expect(await listObjects(scripted({ SELECT: rows(10_000) }), ["d"], kind)).toHaveLength(10_000);
      await expect(listObjects(scripted({ SELECT: rows(10_001) }), ["d"], kind)).rejects.toThrow("more than 10,000");
    }
    const read = scripted({ SELECT: rows(10_000) });
    expect(await listObjects(read, ["d"], "subtable")).toHaveLength(10_000);
    expect(read.asked[0]).toEndWith("LIMIT 10000");
    await expect(listContainers(scripted({ SELECT: rows(10_001) }), undefined)).rejects.toThrow(
      "more than 10,000 databases",
    );
  });

  test("more subtables than the tree lists are counted as a part of them", async () => {
    const counted = async (count: unknown) => (await countObjects(scripted({ "count(*)": [[count]] }), ["d"])).subtable;
    expect(await counted(10_000)).toEqual({ count: 10_000 });
    expect(await counted(10_001)).toMatchObject({ count: 10_000, sampledFrom: expect.stringContaining("of 10,001") });
    expect(await counted("9007199254740993")).toMatchObject({ count: 10_000 });
    expect(await counted(null)).toEqual({ unavailable: "The server answered no number of subtables." });
  });

  test("a kind the server refuses says why, and the others are counted; a broken connection ends it", async () => {
    const refused = scripted({ ins_topics: new TdengineError("permission", "no", 771), ins_stables: [["a", false]] });
    expect(await countObjects(refused, ["d"])).toMatchObject({
      topic: { unavailable: "no" },
      supertable: { count: 1 },
    });
    await expect(countObjects(scripted({ ins_topics: new TdengineError("connection", "cut") }), ["d"])).rejects.toThrow(
      "cut",
    );
  });

  test("a name that is none is left out, and one that is hostile is asked for as a value", async () => {
    const read = scripted({ SELECT: [["a"], [null], ["b\0c"], [""], ["x".repeat(193)]] });
    expect((await listObjects(read, ["a'; DROP"], "topic")).map(({ name }) => name)).toEqual(["a"]);
    expect(read.asked[0]).toContain("db_name = 'a\\'; DROP'");
  });

  test("a stream that runs has no status, and any other state is one", async () => {
    const read = scripted({
      ins_streams: [
        ["a", "Running"],
        ["b", "Stopped"],
        ["c", null],
      ],
    });
    expect((await listObjects(read, ["d"], "stream")).map(({ status }) => status)).toEqual([
      undefined,
      "Stopped",
      undefined,
    ]);
  });

  test("a path of another form asks nothing", async () => {
    const read = scripted({});
    await expect(countObjects(read, [])).rejects.toThrow("Nothing was sent.");
    await expect(listObjects(read, ["a", "b"], "table")).rejects.toThrow("Nothing was sent.");
    await expect(listObjects(read, ["a"], "view")).rejects.toThrow("Nothing was sent.");
    await expect(describeOne(read, ["a"], "table")).rejects.toThrow("Nothing was sent.");
    expect(read.asked).toEqual([]);
  });
});

describe("many at once", () => {
  const described: Row[] = [
    ["ts", "TIMESTAMP", 8, ""],
    [null, "INT", 4, ""],
    ["v", "INT", 4, "", "extra"],
  ];

  test("one that cannot be read is left out, and none readable is a failure", async () => {
    const list = { ins_tables: [["a"], ["b"], ["c"]] };
    const gone = new TdengineError("query", "gone", 9731);
    const some = scripted({ ...list, "`b`": gone, DESCRIBE: described });
    const { details, truncated } = await describeAll(some, { container: ["d"], kind: "table" });
    expect(details.map(({ path }) => path[1])).toEqual(["a", "c"]);
    expect(details[0]!.columns.map(({ name }) => name)).toEqual(["ts", "v"]);
    expect(truncated).toBeUndefined();
    await expect(
      describeAll(scripted({ ...list, DESCRIBE: gone }), { container: ["d"], kind: "table" }),
    ).rejects.toThrow("gone");
    const cut = scripted({ ...list, "`b`": new TdengineError("connection", "cut"), DESCRIBE: described });
    await expect(describeAll(cut, { container: ["d"], kind: "table" })).rejects.toThrow("cut");
  });

  test("the first of them are read, as many as asked for", async () => {
    const read = scripted({ ins_tables: Array.from({ length: 300 }, (_, at) => [`t${at}`]), DESCRIBE: described });
    const few = await describeAll(read, { container: ["d"], kind: "table", limit: 2 });
    expect([few.details.length, few.truncated?.limit]).toEqual([2, 2]);
    expect((await describeAll(read, { container: ["d"], kind: "table" })).details).toHaveLength(200);
  });

  test("a supertable's indexes that cannot be read say why, and too many are not shown in part", async () => {
    const of = async (answer: readonly Row[] | Error) =>
      (await describeOne(scripted({ ins_indexes: answer, DESCRIBE: described }), ["d", "s"], "supertable")).indexes;
    expect(await of(new TdengineError("permission", "no", 771))).toEqual({ unavailable: "no" });
    expect(await of(Array.from({ length: 1_001 }, () => ["i", "c"]))).toMatchObject({
      unavailable: expect.any(String),
    });
    expect(
      await of([
        ["i", "c"],
        ["j", null],
        ["k", ""],
      ]),
    ).toEqual([{ name: "i", columns: ["c"], unique: false }]);
    await expect(of(new TdengineError("connection", "cut"))).rejects.toThrow("cut");
  });
});
