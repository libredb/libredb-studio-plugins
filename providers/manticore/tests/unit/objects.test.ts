/** The tree over what three versions answered, and what it does with a table that is gone or a list that is too long. */
import { describe, expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";
import { countObjects, describeAll, describeOne, kindOf, listObjects } from "../../src/objects";
import { replay, scripted, VERSIONS } from "../helpers/captures";
import { DENIED, errorAnswer, table } from "../helpers/fake-server";
import { refusal } from "../helpers/runs";

const names = (count: number, type = "rt") => Array.from({ length: count }, (_, at) => [`t${at}`, type]);
const tables = (rows: readonly (readonly string[])[]) => table(["Table", "Type"], rows);
const COLUMNS = table(["Field", "Type", "Properties"], [["id", "bigint", ""]]);
const INDEXES = ["Name", "Type", "Enabled", "Percent:long"];

/** A server of `rows` tables, where `more` answers what is not the plain answer. */
function serverOf(rows: readonly (readonly string[])[], more: (sql: string) => object | undefined = () => undefined) {
  return scripted((sql) => {
    if (sql === "SHOW TABLES") return more(sql) ?? tables(rows);
    return more(sql) ?? (sql.startsWith("DESC") ? COLUMNS : table(INDEXES));
  });
}

describe.each(VERSIONS)("%s", (version) => {
  const { send } = replay(version);
  const letters = version.startsWith("27.") ? [] : ["ünï"];

  test("each table is of one kind, and the counts are those of the lists", async () => {
    const listed = async (kind: "table" | "distributed" | "percolate") =>
      (await listObjects(send, kind)).map(({ name }) => name);
    expect(await listed("table")).toEqual(["1st", "big", "columnar1", "parts", "types", "vectors", ...letters]);
    expect(await listed("distributed")).toEqual(["every"]);
    expect(await listed("percolate")).toEqual(["rules"]);
    expect(await countObjects(send)).toEqual({
      table: { count: 6 + letters.length },
      distributed: { count: 1 },
      percolate: { count: 1 },
    });
    expect((await listObjects(send, "distributed"))[0]).toEqual({
      path: ["every"],
      name: "every",
      kind: "distributed",
    });
  });

  test("a table has its columns with the server's words, and the key is id", async () => {
    const { columns, indexes, foreignKeys } = await describeOne(send, ["types"]);
    expect(columns.map(({ name, type }) => `${name} ${type}`)).toEqual([
      ...[
        "id bigint",
        "title text indexed stored",
        "body text stored",
        "tag string",
        "n uint",
        "big bigint",
        "f float",
      ],
      ...["b bool", "ts timestamp", "m mva", "m64 mva64", "j json"],
    ]);
    expect(columns.filter(({ isPrimary }) => isPrimary).map(({ name }) => name)).toEqual(["id"]);
    expect([indexes, foreignKeys]).toEqual([[], []]);
  });

  test("an index of a member of a JSON column is one of that column", async () => {
    const { indexes } = await describeOne(send, ["columnar1"]);
    expect(indexes).toEqual(
      expect.arrayContaining([
        { name: "doc['k']['m']", columns: ["doc"], unique: false },
        { name: "price", columns: ["price"], unique: false },
      ]),
    );
  });

  test("a distributed table has no columns of its own, and one that is not there is the server's refusal", async () => {
    expect(await describeOne(send, ["every"])).toEqual({ path: ["every"], columns: [], indexes: [], foreignKeys: [] });
    expect((await refusal(describeOne(send, ["missing"]))).message).toBe("no such table 'missing'.");
  });
});

test("a list of more tables than the tree holds is counted as unknown, and refused where it is asked for", async () => {
  const { send } = serverOf(names(10_001));
  const unavailable = "This server has more than 10,000 tables, more than the tree lists.";
  expect(await countObjects(send)).toEqual({
    table: { unavailable },
    distributed: { unavailable },
    percolate: { unavailable },
  });
  expect(await refusal(listObjects(send, "table"))).toMatchObject({
    kind: "byte-budget-refusal",
    message: unavailable,
  });
  expect(await listObjects(serverOf(names(10_000)).send, "table")).toHaveLength(10_000);
});

test("a user who may not list the tables is told so, and is shown no empty tree", async () => {
  const { send } = serverOf([], () => DENIED);
  expect((await refusal(countObjects(send))).kind).toBe("permission");
  expect((await refusal(listObjects(send, "table"))).kind).toBe("permission");
});

test("an index list the server refuses is unavailable and not empty", async () => {
  const { send } = serverOf(names(1), (sql) => (sql.endsWith("INDEXES") ? errorAnswer("no") : undefined));
  expect((await describeOne(send, ["t0"])).indexes).toEqual({
    unavailable: "The server does not say which indexes this table has.",
  });
});

describe("many tables", () => {
  test("no more than were asked for are read, and the rest is told", async () => {
    const { send, asked } = serverOf(names(5));
    const { details, truncated } = await describeAll(send, { kind: "table", limit: 3 });
    expect(details.map(({ path }) => path)).toEqual([["t0"], ["t1"], ["t2"]]);
    expect(truncated).toEqual({ limit: 3, reason: "Only the first 3 were read." });
    expect(asked).toHaveLength(7);
    expect((await describeAll(serverOf(names(3)).send, { kind: "table", limit: 3 })).truncated).toBeUndefined();
  });

  test("one that is gone or cannot be named fails none beside it", async () => {
    const gone = (sql: string) => (sql.startsWith("DESC `t1`") ? errorAnswer("no such table 't1'") : undefined);
    const { send, asked } = serverOf([...names(3), ["a`b", "rt"], ["a.@b", "rt"]], gone);
    expect((await describeAll(send, { kind: "table" })).details.map(({ path }) => path)).toEqual([["t0"], ["t2"]]);
    expect(asked.join("\n")).not.toMatch(/a`b|@/);
  });

  test("where the server refuses every one, that is the answer; and a failed connection is no refusal", async () => {
    const denied = serverOf(names(3), (sql) => (sql === "SHOW TABLES" ? undefined : DENIED));
    expect((await refusal(describeAll(denied.send, { kind: "table" }))).kind).toBe("permission");
    const broken = serverOf(names(3), (sql) => (sql.startsWith("DESC `t2`") ? { body: "<html>" } : undefined));
    expect((await refusal(describeAll(broken.send, { kind: "table" }))).kind).toBe("connection");
    expect(await describeAll(serverOf([]).send, { kind: "table" })).toEqual({ details: [] });
  });

  test("what was read before the answers became too many is the answer", async () => {
    const { send } = serverOf(names(9));
    const heavy: Send = async (sql) => ({ ...(await send(sql)), bytes: sql.startsWith("DESC") ? 7 * 1_048_576 : 10 });
    const { details, truncated } = await describeAll(withinTotal(heavy), { kind: "table" });
    expect(details.length).toBeGreaterThan(0);
    expect(details.length).toBeLessThan(5);
    expect(truncated?.limit).toBe(details.length);
    expect(truncated?.reason).toStartWith(`Only ${details.length} were read. The answers to this call are larger`);
  });
});

test("a kind the manifest has not is a defect of the caller", () => {
  for (const kind of ["view", "constructor", "__proto__", ""]) expect(() => kindOf(kind)).toThrow(TypeError);
});
