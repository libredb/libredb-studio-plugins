/** The tree over what each version was captured to answer, and over lists and faults a small server does not have. */
import { describe, expect, test } from "bun:test";
import { TotalPassedError } from "../../src/answer-total";
import { GreptimedbError } from "../../src/errors";
import { countObjects, describeAll, describeOne, kindOf, listDatabases, listObjects, placeOf } from "../../src/objects";
import { replay, VERSIONS } from "../helpers/captures";
import { records, scripted } from "../helpers/fake-server";

const COLUMNS = ["table_name", "column_name", "data_type", "column_key", "is_nullable", "column_default"].map(
  (name) => `${name} String`,
);
const INDEXES = ["table_name String", "index_name String", "column_name String"];
const one = (columns: readonly string[], rows: readonly (readonly unknown[])[]) => ({ body: records(columns, rows) });
const names = (count: number, column = "table_name") =>
  one(
    [`${column} String`],
    Array.from({ length: count }, (_, at) => [`t${at}`]),
  );
const refused = new GreptimedbError("permission", "Not allowed.", { status: 403, code: 7006 });

/** A server with these tables, each of `width` columns. */
const server = (tables: readonly string[], width = 1) =>
  scripted((sql) => {
    const named = tables.filter((name) => sql.includes(`'${name}'`));
    if (sql.includes("information_schema.columns")) {
      const rows = named.flatMap((name) =>
        Array.from({ length: width }, (_, at) => [name, `c${at}`, "int", "", "YES", null]),
      );
      return one(COLUMNS, rows.slice(0, Number(/LIMIT (\d+)$/.exec(sql)?.[1])));
    }
    if (sql.includes("information_schema.statistics")) return one(INDEXES, []);
    return one(
      ["table_name String"],
      tables.map((name) => [name]),
    );
  });

describe.each(VERSIONS)("GreptimeDB %s", (version) => {
  const send = replay(version);

  test("the databases, with the one of the connection marked, also by its name with the catalog", async () => {
    const all = ["empty_db", "greptime_private", "information_schema", "my-db", "public", "shop"];
    for (const [current, name] of [
      ["shop", "shop"],
      ["greptime-my-db", "my-db"],
      ["my-db", "my-db"],
      ["other-shop", undefined],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const databases = await listDatabases(send, current as string);
      expect(databases.map(({ path }) => path)).toEqual(all.map((each) => [each]));
      expect(databases.find(({ isSessionDefault }) => isSessionDefault)?.name).toBe(name);
    }
  });

  test("the counts and the lists of a database agree", async () => {
    expect(await countObjects(send, "shop")).toEqual({ table: { count: 11 }, view: { count: 3 }, flow: { count: 1 } });
    expect(await countObjects(send, "empty_db")).toEqual({
      table: { count: 0 },
      view: { count: 0 },
      flow: { count: 0 },
    });
    expect(await listObjects(send, "shop", "table")).toHaveLength(11);
    expect(await listObjects(send, "shop", "view")).toEqual(
      ["broken", "busy", "busy_named"].map((name) => ({ path: ["shop", name], name, kind: "view" })),
    );
    expect(await listObjects(send, "shop", "flow")).toEqual([
      { path: ["shop", "cpu_avg"], name: "cpu_avg", kind: "flow" },
    ]);
  });

  test("a table's columns with its key, its time and its indexes", async () => {
    const plain = { nullable: true, isPrimary: false };
    expect(await describeOne(send, ["shop", "cpu"], "table")).toEqual({
      path: ["shop", "cpu"],
      columns: [
        { name: "host", type: "string", nullable: true, isPrimary: true },
        { name: "region", type: "string", nullable: true, isPrimary: true },
        { name: "usage", type: "double", ...plain, defaultExpression: "0.5" },
        { name: "cores", type: "int", nullable: false, isPrimary: false },
        { name: "note", type: "string", ...plain },
        { name: "trace_id", type: "string", ...plain },
        {
          name: "ts",
          type: "timestamp(3)",
          nullable: false,
          isPrimary: true,
          defaultExpression: "current_timestamp()",
        },
      ],
      indexes: [
        { name: "FULLTEXT_INDEX_note", columns: ["note"], unique: false },
        { name: "PRIMARY", columns: ["host", "region"], unique: false, constraint: "primary-key" },
        { name: "SKIPPING_INDEX_trace_id", columns: ["trace_id"], unique: false },
        { name: "TIME INDEX", columns: ["ts"], unique: false, constraint: "primary-key" },
      ],
      foreignKeys: [],
    });
    expect(await describeOne(send, ["shop", "a:b@c#d"], "table")).toMatchObject({ columns: [{}, {}] });
    await expect(describeOne(send, ["shop", "nothing"], "table")).rejects.toThrow(
      "The server has no table of this name.",
    );
  });

  test("a view's columns by the names it gives them, and a broken one with the server's words", async () => {
    expect((await describeOne(send, ["shop", "busy_named"], "view")).columns).toEqual([
      { name: "h", type: "String", nullable: true, isPrimary: false },
      { name: "u", type: "Float64", nullable: true, isPrimary: false },
    ]);
    await expect(describeOne(send, ["shop", "broken"], "view")).rejects.toThrow(
      "Failed to decode DataFusion plan: Table not found: greptime.shop.gone.",
    );
  });

  test("all of a kind at once, without the view that is broken", async () => {
    const { details, truncated } = await describeAll(send, "shop", { kind: "table" });
    expect(details.map(({ path }) => path[1])).toEqual(
      (await listObjects(send, "shop", "table")).map(({ name }) => name),
    );
    expect(details.every(({ columns }) => columns.length > 1)).toBe(true);
    expect(truncated).toBeUndefined();
    const views = await describeAll(send, "shop", { kind: "view" });
    expect(views.details.map(({ path }) => path[1])).toEqual(["busy", "busy_named"]);
    expect(views).not.toHaveProperty("truncated");
  });
});

test("a flow stands in the database it writes to, whose name may hold a dot", async () => {
  const flows = [
    ["in_a", "greptime", "greptime.a.sink"],
    ["in_ab", "greptime", "greptime.a.b.sink"],
    ["in_dotted", "greptime", "greptime.a.b"],
    ["nowhere", "greptime", "greptime.gone.sink"],
    ["bare", "", "a.sink"],
  ];
  const { send } = scripted((sql) =>
    sql.includes("schemata")
      ? one(["schema_name String"], [["a"], ["a.b"], ["public"]])
      : one(["flow_name String", "table_catalog String", "sink_table_name String"], flows),
  );
  const of = async (database: string) => (await listObjects(send, database, "flow")).map(({ name }) => name);
  expect(await of("a")).toEqual(["in_a", "in_dotted", "bare"]);
  expect(await of("a.b")).toEqual(["in_ab"]);
  expect(await of("public")).toEqual(["nowhere"]);
});

test("a list that is too long is refused whole, and its number is said not to be known", async () => {
  await expect(listObjects(scripted(() => names(10_001)).send, "shop", "table")).rejects.toThrow(
    "This database has more than 10,000 tables, more than the tree lists.",
  );
  expect(await listObjects(scripted(() => names(10_000)).send, "shop", "view")).toHaveLength(10_000);
  await expect(listDatabases(scripted(() => names(5_001, "schema_name")).send, "a")).rejects.toThrow(
    "This server has more than 5,000 databases, more than the tree lists.",
  );
  const { send } = scripted((sql) =>
    sql.includes("flows")
      ? names(10_001, "flow_name")
      : one(
          ["table_type String", "n Int64"],
          [
            ["BASE TABLE", 9_999],
            ["LOCAL TEMPORARY", 1],
            ["VIEW", 10_001],
          ],
        ),
  );
  expect(await countObjects(send, "shop")).toEqual({
    table: { count: 10_000 },
    view: { unavailable: "This database has more than 10,000 views, more than the tree lists." },
    flow: { unavailable: "This database has more than 10,000 flows, more than the tree lists." },
  });
});

test("flows the user may not read leave the other counts, and a lost connection ends the call", async () => {
  const answering = (error: Error) =>
    scripted((sql) => (sql.includes("flows") ? error : one(["table_type String", "n Int64"], [["VIEW", 2]]))).send;
  expect(await countObjects(answering(refused), "shop")).toEqual({
    table: { count: 0 },
    view: { count: 2 },
    flow: { unavailable: "Not allowed." },
  });
  const lost = new GreptimedbError("connection", "Gone.");
  await expect(countObjects(answering(lost), "shop")).rejects.toBe(lost);
});

test("a table that is dropped between the list and the columns is left out", async () => {
  const { send } = scripted((sql) => {
    if (sql.includes("statistics")) return one(INDEXES, []);
    return sql.includes("columns")
      ? one(COLUMNS, [["b", "n", "int", "", "NO", null]])
      : one(["table_name String"], [["a"], ["b"]]);
  });
  expect((await describeAll(send, "shop", { kind: "table" })).details.map(({ path }) => path[1])).toEqual(["b"]);
});

test("tables are asked for in groups, up to the bound the caller sets", async () => {
  const tables = Array.from({ length: 450 }, (_, at) => `t${String(at).padStart(3, "0")}`);
  const { send, asked } = server(tables);
  const some = await describeAll(send, "shop", { kind: "table", limit: 401 });
  expect(some.details.map(({ path }) => path[1])).toEqual(tables.slice(0, 401));
  expect(some.truncated).toEqual({ limit: 401, reason: "Only the first 401 were read." });
  expect(asked).toHaveLength(1 + 3 * 2);
  expect(asked.at(-1)).toContain("IN ('t400')");
  expect((await describeAll(send, "shop", { kind: "table" })).truncated?.limit).toBe(200);
  expect(await describeAll(send, "shop", { kind: "table", limit: 450 })).not.toHaveProperty("truncated");
});

test("tables with too many columns together are read up to the last that is whole", async () => {
  const { send } = server(["a", "b", "c"], 40_000);
  const { details, truncated } = await describeAll(send, "shop", { kind: "table" });
  expect(details.map(({ path, columns }) => [path[1], columns.length])).toEqual([
    ["a", 40_000],
    ["b", 40_000],
  ]);
  expect(truncated).toEqual({
    limit: 2,
    reason: "Only the first 2 were read. They have more than 100,000 columns together.",
  });
  await expect(describeOne(server(["a"], 100_001).send, ["shop", "a"], "table")).rejects.toThrow(
    "This table has more than 100,000 columns, more than the tree lists.",
  );
});

test("answers that pass the bound of a call leave what was read before, or are the failure", async () => {
  const tables = Array.from({ length: 300 }, (_, at) => `t${at + 100}`);
  const over = (allowed: number) => {
    let columns = 0;
    const { send } = server(tables);
    return (request: { readonly sql: string }) => {
      if (request.sql.includes("information_schema.columns") && ++columns > allowed) throw new TotalPassedError();
      return send(request);
    };
  };
  const { details, truncated } = await describeAll(over(1), "shop", { kind: "table", limit: 300 });
  expect(details).toHaveLength(200);
  expect(truncated).toEqual({
    limit: 200,
    reason:
      "Only the first 200 were read. The answers to this call are larger than 32 MiB together, the most one call may take.",
  });
  await expect(describeAll(over(0), "shop", { kind: "table" })).rejects.toThrow(TotalPassedError);
});

test("views the server refuses one and all are its refusal, and a lost connection is not a broken view", async () => {
  const list = one(["table_name String"], [["a"], ["b"], ["c"]]);
  const views = (answer: (sql: string) => { readonly body: unknown } | Error) =>
    describeAll(scripted((sql) => (sql.includes("information_schema") ? list : answer(sql))).send, "shop", {
      kind: "view",
    });
  await expect(views(() => refused)).rejects.toBe(refused);
  const lost = new GreptimedbError("connection", "Gone.", { unsettled: true });
  await expect(views((sql) => (sql.includes('"b"') ? lost : one(["x Int64"], [])))).rejects.toBe(lost);
  const full = new GreptimedbError("database", "No room.", { status: 503, code: 6001 });
  await expect(views((sql) => (sql.includes('"b"') ? full : one(["x Int64"], [])))).rejects.toBe(full);
  const rest = await views((sql) => (sql.includes('"b"') ? refused : one(["x Int64"], [])));
  expect(rest.details.map(({ path }) => path[1])).toEqual(["a", "c"]);
});

test("no statement is sent for a name that could end its quotes", async () => {
  const { send, asked } = scripted(() => names(0));
  for (const name of ["a'b", 'a"b', "a b", "a\\b", "ü", "", "a\n", "1a"]) {
    for (const kind of ["table", "view"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await expect(describeOne(send, ["shop", name], kind)).rejects.toThrow("is not a name GreptimeDB can have");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(describeOne(send, [name, "a"], kind)).rejects.toThrow("is not a name GreptimeDB can have");
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await expect(listObjects(send, name, "table")).rejects.toThrow("Nothing was sent.");
  }
  expect(asked).toEqual([]);
});

test("a kind is one of the manifest's, and a path has two parts", () => {
  expect(kindOf("flow")).toBe("flow");
  expect(() => kindOf("index")).toThrow(TypeError);
  expect(placeOf(["a", "b"])).toEqual(["a", "b"]);
  expect(placeOf([])).toEqual(["", ""]);
});
