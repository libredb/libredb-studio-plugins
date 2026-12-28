/** The tree on the three products, through the record. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { exactly, identifier, MAX_DESCRIBED } from "../../src/objects";
import {
  type FakeHive,
  type FakeOptions,
  type FakeStatement,
  failed,
  rowSet,
  startFakeHive,
} from "../helpers/fake-hive";
import { opened, type Opened, refusalOf } from "../helpers/served";

const running: { server: FakeHive; hive: Opened }[] = [];

afterEach(async () => {
  for (const { server, hive } of running.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- the connection closes before its server stops.
    await hive.close();
    // oxlint-disable-next-line no-await-in-loop -- the connection closes before its server stops.
    await server.stop();
  }
});

async function connected(options: FakeOptions = {}) {
  const server = await startFakeHive(options);
  const engine = options.product === "Impala" ? "impala" : "hive";
  const hive = await opened(server.port, { engine, connection: { database: "shop" } });
  running.push({ server, hive });
  return { server, hive };
}

const lines = (rows: readonly (readonly string[])[]): FakeStatement => ({
  columns: (rows[0] ?? ["c"]).map(() => ({ name: "c", type: 7 })),
  rows,
});

test("a name is escaped in a pattern and quoted in a statement", () => {
  expect(exactly(String.raw`a_b%c\d`)).toBe(String.raw`a\_b\%c\\d`);
  expect(identifier("a`b")).toBe("`a``b`");
});

describe("the tree", () => {
  test("lists the databases, the connection's own marked", async () => {
    const { hive } = await connected();
    const { containers } = await hive.tree({ action: "containers" });
    expect(containers).toEqual([
      { path: ["default"], name: "default", level: 0 },
      { path: ["shop"], name: "shop", level: 0, isSessionDefault: true },
      { path: ["a_b"], name: "a_b", level: 0 },
      { path: ["axb"], name: "axb", level: 0 },
    ]);
  });

  test.each([
    ["Apache Hive", "SHOW FUNCTIONS LIKE 'shop.%'", [["shop.my_f"], ["upper"]], ["my_f"]],
    [
      "Spark SQL",
      "SHOW USER FUNCTIONS IN `shop`",
      [["engine_id"], ["spark_catalog.shop.my_f"], ["spark_catalog.other.my_g"]],
      ["my_f"],
    ],
    [
      "Impala",
      "SHOW FUNCTIONS IN `shop`",
      [
        ["STRING", "my_f(STRING)", "JAVA", "false"],
        ["INT", "my_f(INT)", "JAVA", "false"],
      ],
      ["my_f(STRING)", "my_f(INT)"],
    ],
  ] as const)("counts and lists the kinds of a database on %s", async (product, statement, rows, names) => {
    const { server, hive } = await connected({ product, statement: () => lines(rows) });
    const { counts } = await hive.tree({ action: "count", container: ["shop"] });
    expect(counts).toEqual({
      table: { count: 3 },
      view: { count: 1 },
      ...(product === "Impala" ? {} : { materialized_view: { count: 1 } }),
      function: { count: names.length },
    });
    expect(server.statements).toEqual([statement]);
    const { objects } = await hive.tree({ action: "list", container: ["shop"], kind: "function" });
    expect(objects).toEqual(names.map((name) => ({ path: ["shop", name], name, kind: "function" })));
    const views = await hive.tree({ action: "list", container: ["shop"], kind: "view" });
    expect(views.objects).toEqual([{ path: ["shop", "v_orders"], name: "v_orders", kind: "view" }]);
  });

  test("a table whose name is another's pattern shows its own columns, in the server's order", async () => {
    const { server, hive } = await connected();
    const { detail } = await hive.tree({ action: "describe", path: ["shop", "a_b"], kind: "table" });
    expect(detail).toEqual({
      path: ["shop", "a_b"],
      columns: [
        { name: "id", type: "BIGINT", nullable: false, isPrimary: false },
        { name: "amount", type: "DECIMAL(10,2)", nullable: true, isPrimary: false },
        { name: "code", type: "VARCHAR(6)", nullable: true, isPrimary: false },
        { name: "day", type: "DATE", nullable: true, isPrimary: false },
      ],
      indexes: [],
      foreignKeys: [],
    });
    const asked = server.calls.find(({ name }) => name === "GetColumns")?.request;
    expect(asked).toMatchObject({ "3": "shop", "4": String.raw`a\_b` });
    expect(await refusalOf(hive.tree({ action: "describe", path: ["shop", "nope"], kind: "table" }))).toMatchObject({
      kind: "query",
      message: "The server has no shop.nope.",
    });
  });

  test("the relations of a database are described in one read, up to the limit", async () => {
    const { server, hive } = await connected();
    const all = await hive.tree({ action: "describeMany", container: ["shop"], kind: "table" });
    expect(all.details.map(({ path, columns }) => [path[1], columns.length])).toEqual([
      ["a_b", 4],
      ["axb", 4],
      ["orders", 4],
    ]);
    expect(all.truncated).toBeUndefined();
    expect(server.names().filter((name) => name === "GetColumns")).toHaveLength(1);
    const some = await hive.tree({ action: "describeMany", container: ["shop"], kind: "table", limit: 2 });
    expect(some.details.map(({ columns }) => columns.length)).toEqual([4, 4]);
    expect(some.truncated).toEqual({ limit: 2, reason: "Only the first 2 of 3 are described." });
    expect(MAX_DESCRIBED).toBe(2_000);
  });

  test("functions a user may not list say why, and the relations still count", async () => {
    const { hive } = await connected({ statement: () => ({ instead: failed("not yours", "42501") }) });
    const { counts } = await hive.tree({ action: "count", container: ["shop"] });
    expect(counts).toMatchObject({ table: { count: 3 }, function: { unavailable: "not yours" } });
  });
});

describe("the source", () => {
  test("is the server's own statement, its lines joined", async () => {
    const { server, hive } = await connected({ statement: () => lines([["CREATE TABLE `a`("], ["  `id` int)"]]) });
    expect(await hive.source(["shop", "a`b"], "table")).toBe("CREATE TABLE `a`(\n  `id` int)");
    expect(server.statements).toEqual(["SHOW CREATE TABLE `shop`.`a``b`"]);
  });

  test("of an Impala function is asked by its name without its arguments", async () => {
    const { server, hive } = await connected({ product: "Impala", statement: () => lines([["CREATE FUNCTION"]]) });
    await hive.source(["shop", "my_f(STRING, INT)"], "function");
    expect(server.statements).toEqual(["SHOW CREATE FUNCTION `shop`.`my_f`"]);
  });

  test("past Studio's length is cut, and says so", async () => {
    const { hive } = await connected({ statement: () => lines([["x".repeat(SOURCE_CHARACTER_LIMIT + 1)]]) });
    expect(await hive.source(["shop", "a"], "table")).toHaveLength(SOURCE_CHARACTER_LIMIT);
  });

  test("of an object the server says nothing of is missing", async () => {
    const { hive } = await connected({ statement: () => lines([]) });
    expect(await refusalOf(hive.source(["shop", "a"], "table"))).toMatchObject({
      message: "The server has no shop.a.",
    });
  });
});

const REFUSED =
  "org.apache.hive.service.cli.HiveSQLException: Permission denied: Principal [name=bob, type=USER] does not have following privileges for operation GET_COLUMNS [[SELECT] on Object [type=TABLE_OR_VIEW, name=hive.shop.axb]]";

/** A server that refuses to name the columns of the relations `refuses` holds of, alone or among others. */
const guarding = (refuses: (name: string) => boolean): FakeOptions => ({
  instead({ name, request }) {
    if (name !== "GetColumns") return undefined;
    const pattern = String(request["4"]).replaceAll("\\", "");
    return pattern === "%" || refuses(pattern) ? failed(REFUSED) : undefined;
  },
});

describe("a user who may not read every table", () => {
  test("is told of the others, and that one is left out", async () => {
    const { hive } = await connected(guarding((name) => name === "axb"));
    const { details, truncated } = await hive.tree({ action: "describeMany", container: ["shop"], kind: "table" });
    expect(details.map(({ path, columns }) => [path[1], columns.length])).toEqual([
      ["a_b", 4],
      ["orders", 4],
    ]);
    expect(truncated).toEqual({ limit: 2, reason: "The server refuses this user the columns of 1 of 3." });
  });

  test("and may read none gets the server's sentence", async () => {
    const { hive } = await connected(guarding(() => true));
    expect(await refusalOf(hive.tree({ action: "describeMany", container: ["shop"], kind: "table" }))).toMatchObject({
      kind: "permission",
      message: expect.stringMatching(/^Permission denied: Principal \[name=bob, type=USER\]/),
    });
  });

  test("opens the connection though the default database is hidden from that user", async () => {
    const server = await startFakeHive({
      instead: ({ name }) => (name === "GetSchemas" ? failed(REFUSED) : undefined),
    });
    const hive = await opened(server.port);
    running.push({ server, hive });
    expect(server.names()).not.toContain("GetSchemas");
  });
});

test("one read of the tree is bounded over all its messages", async () => {
  let fetches = 0;
  const wide = "x".repeat(1024 * 1024);
  const { hive } = await connected({
    instead(call) {
      if (call.name !== "FetchResults" || fetches < 0) return undefined;
      fetches += 1;
      // The open's own read is answered as ever.
      if (fetches <= 2) return undefined;
      const row = Array.from({ length: 5 }, () => wide);
      return [
        [1, { struct: [[1, { i32: 0 }]] }],
        [3, { struct: rowSet([7, 7, 7, 7, 7], [row]) }],
      ];
    },
  });
  expect(await refusalOf(hive.tree({ action: "list", container: ["shop"], kind: "table" }))).toMatchObject({
    message: "The server's answers to this read are larger than 64 MiB together, which is more than Studio reads.",
  });
  expect(fetches).toBeLessThan(20);
});

test("a catalog read is sent once more where the server had ended the session, and then on a new one", async () => {
  let ended = false;
  const { server, hive } = await connected({
    instead(call) {
      if (!ended || call.name !== "GetSchemas") return undefined;
      ended = false;
      return failed("Invalid SessionHandle: SessionHandle [0]");
    },
  });
  ended = true;
  expect((await hive.tree({ action: "containers" })).containers).toHaveLength(4);
  expect(server.names().filter((name) => name === "OpenSession")).toHaveLength(2);
});

test("a stopped read answers at once, ends its session on a second socket, and the next read opens a new one", async () => {
  let holds = false;
  const { server, hive } = await connected({
    instead: (call) => (holds && call.name === "GetSchemas" ? "hold" : undefined),
  });
  holds = true;
  const controller = new AbortController();
  const reading = refusalOf(hive.tree({ action: "containers" }, { signal: controller.signal }));
  while (server.names().at(-1) !== "GetSchemas" || server.names().length < 6) await Bun.sleep(1);
  controller.abort();
  expect(await reading).toMatchObject({ kind: "cancelled" });
  holds = false;
  expect((await hive.tree({ action: "containers" })).containers).toHaveLength(4);
  while (!server.calls.some(({ name, connection }) => name === "CloseSession" && connection === 2)) await Bun.sleep(1);
});

test("a session that rested is asked first whether it is still there, and opened again where it is not", async () => {
  let gone = false;
  const { server, hive } = await connected({
    instead: (call) =>
      gone && call.name === "GetInfo" ? failed("Invalid SessionHandle: SessionHandle [0]") : undefined,
  });
  const now = performance.now();
  const clock = spyOn(performance, "now");
  try {
    server.calls.length = 0;
    clock.mockReturnValue(now + 60_000);
    await hive.tree({ action: "containers" });
    expect(server.names().slice(0, 2)).toEqual(["GetInfo", "GetSchemas"]);
    gone = true;
    server.calls.length = 0;
    clock.mockReturnValue(now + 120_000);
    expect((await hive.tree({ action: "containers" })).containers).toHaveLength(4);
    expect(server.names().filter((name) => ["GetInfo", "OpenSession", "GetSchemas"].includes(name))).toEqual([
      "GetInfo",
      "OpenSession",
      "GetSchemas",
    ]);
  } finally {
    clock.mockRestore();
  }
});
