/** The tree over what each engine of each version answered. */
import { describe, expect, test } from "bun:test";
import { countObjects, describeAll, describeOne, listContainers, listObjects } from "../../src/catalog";
import { AnswerError, ConnectionLostError } from "../../src/errors";
import type { Read } from "../../src/reads";
import { readSource } from "../../src/source";
import { capturedRead, SERVERS } from "../helpers/captures";

const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

describe.each(SERVERS)("the tree of %s", (server) => {
  const read = capturedRead(server);
  const hasView = server.startsWith("2.18");

  test("holds the schemas, with the connection's own named", async () => {
    const { containers } = await listContainers(read);
    expect(containers.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["PUBLIC", "SHOP", "SYS", "personCache"]) as never,
    );
    const own = async (schema?: string) =>
      (await listContainers(read, schema)).containers.filter((each) => each.isSessionDefault).map(({ name }) => name);
    expect([await own(), await own("personCache"), await own("public")]).toEqual([["PUBLIC"], ["personCache"], []]);
  });

  test("counts and lists the tables and views of a schema", async () => {
    expect(await countObjects(read, ["PUBLIC"])).toEqual({ table: { count: 6 }, view: { count: hasView ? 1 : 0 } });
    expect((await listObjects(read, ["PUBLIC"], "table")).map(({ name }) => name).sort()).toEqual(
      ["CITY", "NUMBERS", "TIMES", "T_ALL", "it's. small", 'odd "t"'].sort(),
    );
    expect((await listObjects(read, ["SYS"], "view")).map(({ name }) => name)).toContain("SQL_QUERIES");
  });

  test("describes a table in the order it was made in, with its key, its types and its indexes", async () => {
    const { columns, indexes } = await describeOne(read, ["PUBLIC", "CITY"], "table");
    expect(columns.map(({ name, type }) => `${name} ${type}`)).toEqual([
      "ID INT",
      "CODE VARCHAR(3)",
      "NAME VARCHAR(40)",
      "AREA DECIMAL(10,2)",
      "D DATE",
      "T TIME",
      "TS TIMESTAMP",
      "U UUID",
      "B VARBINARY(8)",
      "F BOOLEAN",
      "R REAL",
      "DO DOUBLE",
      "S SMALLINT",
      "TI TINYINT",
      "C VARCHAR(4)",
      "VB VARBINARY",
    ]);
    expect(columns.filter(({ isPrimary }) => isPrimary).map(({ name }) => name)).toEqual(["ID", "CODE"]);
    expect(columns.filter(({ nullable }) => !nullable).map(({ name }) => name)).toEqual(["ID", "CODE", "NAME"]);
    expect(columns.find(({ name }) => name === "NAME")).toMatchObject({ defaultValue: "none" });
    expect(indexes).toEqual(
      expect.arrayContaining([
        { name: "CITY_NAME", columns: expect.arrayContaining(["NAME", "AREA"]) as never, unique: false },
        expect.objectContaining({ name: "_key_PK", unique: true }),
      ]) as never,
    );
  });

  test("describes a name with quotes, a dot and small letters, and a table of a cache", async () => {
    // One engine takes no table whose name holds a quote and no letter case, and lists its columns all the same.
    const odd = await describeOne(read, ["PUBLIC", 'odd "t"'], "table");
    expect(odd.columns.map(({ name }) => name).sort()).toEqual(["I d", "v'v"]);
    const small = await describeOne(read, ["PUBLIC", "it's. small"], "table");
    expect(small.columns.map(({ name }) => name).sort()).toEqual(['a"b', "Ü"]);
    const person = await describeOne(read, ["personCache", "PERSON"], "table");
    expect(person.columns.map(({ name }) => name)).toEqual(expect.arrayContaining(["NAME", "AGE"]) as never);
  });

  test("describes a view of the server's own, and says of what is not there that it is not", async () => {
    const { columns, indexes } = await describeOne(read, ["SYS", "NODES"], "view");
    expect(columns.slice(0, 2).map(({ name }) => name)).toEqual(["NODE_ID", "CONSISTENT_ID"]);
    expect(new Set(columns.map(({ type }) => type))).not.toContain("unknown");
    expect(indexes).toEqual([]);
    expect(await failure(describeOne(read, ["PUBLIC", "NOWHERE"], "table"))).toStartWith("The table NOWHERE does not");
  });
});

/** Answers each statement by the first word it holds of `answers`. */
function reading(answers: Readonly<Record<string, readonly (readonly unknown[])[] | Error>>, columns = ["N"]): Read {
  return async (sql) => {
    const found = Object.entries(answers).find(([word]) => sql.includes(word))?.[1] ?? [];
    if (found instanceof Error) throw found;
    return { columns, rows: found as never };
  };
}

describe("a schema of many tables", () => {
  const many = (count: number) => Array.from({ length: count }, (_, at) => [`T${at}`]);

  test("lists 10,000 and no more", async () => {
    expect(await listObjects(reading({ TABLES: many(10_000) }), ["A"], "table")).toHaveLength(10_000);
    const read = reading({ TABLES: many(10_001) });
    const told = "This schema has more than 10,000 tables, more than the tree lists.";
    expect(await failure(listObjects(read, ["A"], "table"))).toBe(told);
    expect(await countObjects(read, ["A"])).toEqual({ table: { unavailable: told }, view: { count: 0 } });
    expect(await failure(listContainers(reading({ SCHEMAS: many(10_001) })))).toBe(
      "This server has more than 10,000 schemas, more than the tree lists.",
    );
  });

  test("describes the first 200, and says so", async () => {
    const read = reading({ "SYS.TABLES": many(300) });
    const { details, truncated } = await describeAll(read, { container: ["A"], kind: "table" });
    expect([details.length, truncated]).toEqual([200, { limit: 200, reason: "Only the first 200 were read." }]);
    expect(await describeAll(read, { container: ["A"], kind: "table", limit: 300 })).not.toHaveProperty("truncated");
  });
});

describe("what cannot be read", () => {
  const gone = new AnswerError("query", "gone", "1");
  const lost = new ConnectionLostError();

  test("is left out beside what can, told where it is all there is, and never hides a broken connection", async () => {
    const list = [["A"], ["B"]];
    const some = reading({ "SYS.TABLES": list, '"B"': gone });
    expect((await describeAll(some, { container: ["S"], kind: "table" })).details.map(({ path }) => path)).toEqual([
      ["S", "A"],
    ]);
    const none = reading({ "SYS.TABLES": list, "WHERE 1 = 0": gone });
    expect(await failure(describeAll(none, { container: ["S"], kind: "table" }))).toBe("gone");
    for (const word of ["SYS.TABLES", "WHERE 1 = 0", "SYS.INDEXES"]) {
      const broken = reading({ ...(word === "SYS.TABLES" ? {} : { "SYS.TABLES": list }), [word]: lost });
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(describeAll(broken, { container: ["S"], kind: "table" }))).toBe(lost.message);
    }
    const second = reading({ "SYS.TABLES": list, '"B" WHERE 1 = 0': lost });
    expect(await failure(describeAll(second, { container: ["S"], kind: "table" }))).toBe(lost.message);
    expect(await failure(countObjects(reading({ "SYS.VIEWS": lost }), ["S"]))).toBe(lost.message);
  });

  test("an index the server keeps for itself beside one of the table's is left out", async () => {
    const rows = [
      ["A_IDX", '"A" ASC, "B""C" DESC', false],
      ["A_IDX_proxy", '"A" ASC', false],
      ["ODD", null, false],
    ];
    expect((await describeOne(reading({ "SYS.INDEXES": rows }), ["S", "A"], "table")).indexes).toEqual([
      { name: "A_IDX", columns: ["A", 'B"C'], unique: false },
    ]);
  });

  test("of the indexes is told in their place", async () => {
    const { indexes } = await describeOne(reading({ "SYS.INDEXES": gone }), ["S", "A"], "table");
    expect(indexes).toEqual({ unavailable: "gone" });
  });

  test("a path or a kind the tree does not have is refused before anything is asked", async () => {
    const read = reading({});
    expect(await failure(listObjects(read, ["A", "B"], "table"))).toContain("no level under one");
    expect(await failure(listObjects(read, [], "table"))).toContain("no level under one");
    expect(await failure(listObjects(read, ["A"], "index"))).toContain("no such kind");
    expect(await failure(describeOne(read, ["A"], "table"))).toContain("named by its schema and its own name");
    expect(await failure(describeOne(read, ["A", "B", "C"], "table"))).toContain("named by its schema");
  });

  test("a table of an entry alone has the key and the value as its columns, also where no SELECT * runs", async () => {
    const read: Read = async (sql) => {
      if (sql.startsWith("SELECT *")) throw new AnswerError("query", "The server refused it.", "1");
      const rows = ["_KEY", "_VAL"].map((name) => [name, "java.lang.Integer", null, null, true, null, null]);
      return { columns: [], rows: sql.includes("SYS.TABLE_COLUMNS") ? rows : [] };
    };
    const { columns } = await describeOne(read, ["odd.Na me", "STRING"], "table");
    expect(columns.map(({ name, type }) => `${name} ${type}`)).toEqual(["_KEY INT", "_VAL INT"]);
  });

  test("a type the server does not list, and a class of a user's own", async () => {
    const read = reading({ TABLE_COLUMNS: [["A", "org.example.Person", -1, -1, true, false, null]] }, ["A", "B"]);
    const { columns } = await describeOne(read, ["S", "T"], "table");
    expect(columns.map(({ type }) => type)).toEqual(["OTHER", "unknown"]);
  });
});

describe("a default the server states as the text null", () => {
  const read: Read = async (sql) => {
    const rows = sql.includes("SYS.TABLE_COLUMNS")
      ? [
          ["ID", "java.lang.Integer", -1, -1, true, true, "null"],
          ["NAME", "java.lang.String", 40, -1, true, false, "none"],
        ]
      : sql.includes("SYS.TABLES")
        ? [["CITY"]]
        : [];
    return { columns: sql.startsWith("SELECT *") ? ["ID", "NAME"] : [], rows };
  };
  const defaultsOf = (columns: readonly { readonly defaultValue?: string }[]) =>
    columns.map(({ defaultValue }) => defaultValue);

  test("is none on GridGain, for one table, for all and in the source", async () => {
    const one = await describeOne(read, ["PUBLIC", "CITY"], "table", "8.9.41");
    expect(defaultsOf(one.columns as never)).toEqual([undefined, "none"]);
    const all = await describeAll(read, { container: ["PUBLIC"], kind: "table" }, "8.9.41");
    expect(all.details.map(({ columns }) => defaultsOf(columns as never))).toEqual([[undefined, "none"]]);
    const { parts } = await readSource(read, ["PUBLIC", "CITY"], "table", "8.9.41");
    expect(JSON.stringify(parts)).not.toContain('\\"defaultValue\\": \\"null\\"');
    expect(JSON.stringify(parts)).toContain('\\"defaultValue\\": \\"none\\"');
  });

  test("is that text on Apache Ignite 2 and where the version is not known", async () => {
    for (const version of ["2.18.0", undefined]) {
      const { columns } = await describeOne(read, ["PUBLIC", "CITY"], "table", version);
      expect([version, defaultsOf(columns as never)]).toEqual([version, ["null", "none"]]);
    }
  });
});
