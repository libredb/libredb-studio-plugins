/** The calls beside the editor's where the server refuses a part, answers another form or holds more than is read. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { planStatement, renderPlan } from "../../src/plan";
import { type FakeServer, fakeServer, table } from "../helpers/fake-server";
import {
  callContext,
  type Handle,
  type Loose,
  type Opening,
  openContext,
  panelOf,
  refusalOf,
  run,
  served,
  treeOf,
} from "../helpers/served";

const provider = served();
const ctx = () => callContext();
let server: FakeServer;
let handle: Handle;
beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
});
beforeEach(() => {
  server.requests.length = 0;
  server.routes.clear();
});
afterAll(async () => {
  await provider.close(handle, ctx());
  await server.close();
});

/** What a database that holds nothing answers to each read of the package's own. */
function nothing(statement: string): object {
  if (statement === "PRAGMA foreign_keys") return table(["foreign_keys integer"], [[0]]);
  if (statement.includes("page_count")) return table(["bytes integer"], [[null]]);
  if (statement.includes(" AS kind, count(*)")) return table(["kind text", "n integer"]);
  if (statement.includes("pragma_table_xinfo")) return table(["name", "type", "notnull", "dflt_value", "pk"]);
  if (statement.includes("pragma_index_list")) return table(["name", "unique", "origin", "column_name"]);
  if (statement.includes("pragma_foreign_key_list")) {
    return table(["parent", "column_name", "parent_column", "parent_key"]);
  }
  return table([statement.startsWith("SELECT sql") ? "sql" : "name"]);
}

/** An answer to a read whose every statement comes to what `result` says of it. */
const answering = (result: (statement: string) => object) =>
  server.routes.set("/db/query", ({ statements }) => ({ body: { results: statements.map(result) } }));

describe("the cautions of Test Connection", () => {
  async function cautions(opening: Opening = {}): Promise<Record<string, string>> {
    const own = await provider.open(openContext(server.port, opening));
    const { cautions: told = [] } = (await provider.testConnection?.check?.(own.handle, ctx())) ?? {};
    await provider.close(own.handle, ctx());
    return Object.fromEntries(told.map(({ id, text }) => [id, text]));
  }
  const node = (reachable: boolean) => ({ reachable });

  test("are none for a node that has all", async () => {
    server.routes.set("/status", { body: { http: { auth: "enabled" }, store: {} } });
    server.routes.set("/nodes", { body: { nodes: [node(true)] } });
    expect(await cautions()).toEqual({});
  });

  test("name what is missing", async () => {
    server.routes.set("/status", { body: { http: { auth: "disabled" }, store: {} } });
    server.routes.set("/nodes", { body: { nodes: [node(true), node(false), node(false)] } });
    const told = await cautions();
    expect(Object.keys(told)).toEqual(["no-sign-in", "nodes-unreachable"]);
    expect(told["nodes-unreachable"]).toBe("2 of 3 nodes of the cluster do not answer.");
  });

  test("say that a user may not ask for the state", async () => {
    expect(Object.keys(await cautions())).toEqual(["no-status"]);
  });

  test.each([
    ["v8.43.3", true],
    ["v8.43.4", false],
    ["v10.11.9", false],
    ["v10.12.0", true],
    ["v11.0.0-rc1", true],
    ["", true],
  ])("name the version %j where it is outside the tested ones", async (version, told) => {
    server.routes.set("/db/query", ({ statements }) => ({
      headers: { "x-rqlite-version": version },
      body: { results: statements.map((each) => server.results.get(each)) },
    }));
    expect(Object.keys(await cautions()).includes("version-not-tested")).toBe(told);
  });
});

describe("the overview", () => {
  const overview = () => panelOf(provider, handle, "overview");
  const idsOf = ({ metrics }: Loose) => metrics.map(({ id }: Loose) => id);

  test("shows what a query answers to a user who may ask no more", async () => {
    answering((statement) =>
      statement.includes("page_count") ? table(["bytes integer"], [[8_192]]) : nothing(statement),
    );
    expect(await overview()).toMatchObject({ uptime: "N/A", databaseSizeBytes: 8_192, tableCount: 0, indexCount: 0 });
    expect(idsOf(await overview())).toEqual(["sqlite-version", "foreign-keys"]);
  });

  test.each([
    [0, "not checked"],
    [1, "checked"],
  ])("tells whether the node checks foreign keys: %d", async (stated, told) => {
    answering((statement) =>
      statement === "PRAGMA foreign_keys" ? table(["foreign_keys integer"], [[stated]]) : nothing(statement),
    );
    expect((await overview()).metrics).toContainEqual({ id: "foreign-keys", label: "Foreign keys", value: told });
  });

  test("leaves out what is no figure, no name and no time", async () => {
    answering(nothing);
    server.routes.set("/status", {
      body: {
        node: { start_time: "yesterday", current_time: 7 },
        store: { raft: { state: "Leader\nx", applied_index: "9" }, leader: { node_id: "10.0.0.1:4002" }, dir_size: {} },
      },
    });
    const shown = await overview();
    expect(shown).toMatchObject({ uptime: "N/A", databaseSize: "N/A" });
    expect(idsOf(shown)).toEqual(["sqlite-version", "foreign-keys"]);
  });

  test.each([
    ["2026-01-01T00:00:00.4Z", "0s"],
    ["2026-01-01T00:00:59Z", "59s 0"],
    ["2026-01-02T03:04:05Z", "1d 3h"],
    ["2026-01-01T02:00:05Z", "2h 0m"],
  ])("tells the time a node has been up at %s", async (now, told) => {
    answering(nothing);
    server.routes.set("/status", {
      body: { node: { start_time: "2026-01-01T00:00:00Z", current_time: now }, store: {} },
    });
    expect((await overview()).uptime).toBe(told.replace(/ 0$/, ""));
  });

  test("marks the nodes of a cluster where one does not answer", async () => {
    answering(nothing);
    for (const [reachable, more] of [
      [false, { value: "1 of 2", status: "warning" }],
      [true, { value: "2 of 2" }],
    ] as const) {
      server.routes.set("/nodes", { body: { nodes: [{ reachable: true }, { reachable }] } });
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const { metrics } = await overview();
      expect(metrics.find(({ id }: Loose) => id === "nodes")).toEqual({
        ...{ id: "nodes", label: "Nodes that answer" },
        ...more,
      });
    }
  });

  test("fails where the node does", async () => {
    answering(nothing);
    server.routes.set("/status", { status: 500, body: "no disk" });
    expect(await refusalOf(overview())).toEqual({ kind: "database", message: "no disk." });
  });
});

describe("the tree", () => {
  const tree = (request: object) => treeOf(provider, handle, request);

  test("reads the first 5,000 of a kind, 200 in each request, and says so", async () => {
    const names = Array.from({ length: 5_001 }, (_, at) => [`t${at}`]);
    const column = table(
      ["name text", "type text", "notnull integer", "dflt_value text", "pk integer"],
      [["a", "INT", 0, null, 0]],
    );
    answering((statement) => {
      if (statement.startsWith("SELECT name FROM pragma_table_list")) return table(["name text"], names);
      return statement.includes("table_xinfo") ? column : nothing(statement);
    });
    const { details, truncated } = await tree({ action: "describeMany", container: [], kind: "table" });
    expect(details).toHaveLength(5_000);
    expect(truncated).toEqual({ limit: 5_000, reason: "Only the first 5,000 of 5,001 were read." });
    expect(server.requests).toHaveLength(26);
    expect(server.requests[1]?.statements).toHaveLength(600);
    const few = await tree({ action: "describeMany", container: [], kind: "table", limit: 2 });
    expect(few.details).toHaveLength(2);
  });

  describe("reads no further than it may, and says so", () => {
    const names = Array.from({ length: 1_000 }, (_, at) => [`t${at}`]);
    const column = table(
      ["name text", "type text", "notnull integer", "dflt_value text", "pk integer"],
      [["a", "INT", 0, null, 0]],
    );
    /** The answers to all tables, `padding` characters behind each, `then` run with each. */
    const read = async (padding: number, then: () => void): Promise<Loose> => {
      server.routes.set("/db/query", ({ statements }) => {
        const [first = ""] = statements;
        if (first.startsWith("SELECT name FROM pragma_table_list"))
          return { body: { results: [table(["name text"], names)] } };
        then();
        const results = statements.map((each) => (each.includes("table_xinfo") ? column : nothing(each)));
        return { body: JSON.stringify({ results }) + " ".repeat(padding) };
      });
      return tree({ action: "describeMany", container: [], kind: "table" });
    };
    const truncated = { limit: 400, reason: "Only the first 400 of 1,000 were read." };

    test("in what the answers hold", async () => {
      expect(await read(9 * 1_048_576, () => undefined)).toMatchObject({ truncated });
    });

    test("in time", async () => {
      const now = performance.now.bind(performance);
      let passed = 0;
      const clock = spyOn(performance, "now").mockImplementation(() => now() + passed);
      try {
        expect(await read(0, () => void (passed += 16_000))).toMatchObject({ truncated });
      } finally {
        clock.mockRestore();
      }
    });
  });

  test("shows a source up to a million characters, and says so", async () => {
    answering(() => table(["sql text"], [["x".repeat(1_000_001)]]));
    const source = await provider.objects?.source?.(handle, { path: ["t"], kind: "table" }, ctx());
    const part = source?.parts[0] as Loose;
    expect(part.text.length).toBeLessThanOrEqual(1_000_000);
    expect(part.truncated).toBeDefined();
  });

  test("says that an object is not there", async () => {
    answering(nothing);
    const gone = { kind: "query", message: "This database has no table or view of this name." };
    expect(await refusalOf(tree({ action: "describe", path: ["t"], kind: "table" }))).toEqual(gone);
    const source = provider.objects?.source?.(handle, { path: ["t"], kind: "view" }, ctx());
    expect(await refusalOf(source)).toEqual({ kind: "query", message: "This database has no view of this name." });
  });

  test("describes the others where one table is gone by then", async () => {
    answering((statement) => {
      if (statement.startsWith("SELECT name FROM pragma_table_list"))
        return table(["name text"], [["a"], ["b"], ["c"]]);
      if (!statement.includes("table_xinfo") || statement.includes("('b'")) return nothing(statement);
      return table(
        ["name text", "type text", "notnull integer", "dflt_value text", "pk integer"],
        [["x", "INT", 0, null, 0]],
      );
    });
    const { details, truncated } = await tree({ action: "describeMany", container: [], kind: "table" });
    expect(details.map(({ path }: Loose) => path)).toEqual([["a"], ["c"]]);
    expect(truncated).toBeUndefined();
  });

  test("puts a name into the statement as a literal", async () => {
    answering(nothing);
    await refusalOf(tree({ action: "describe", path: ["a'); DROP TABLE t --"], kind: "table" }));
    expect(server.requests[0]?.statements[0]).toContain("pragma_table_xinfo('a''); DROP TABLE t --', 'main')");
  });

  test("takes no row without a name", async () => {
    answering(() => table(["name"], [[null]]));
    expect((await refusalOf(tree({ action: "list", container: [], kind: "table" }))).message).toContain(
      "not one of rqlite",
    );
  });
});

describe("maintenance", () => {
  const maintain = (request: object) => provider.maintenance?.run?.(handle, request as never, ctx());

  test("tells the faults the check finds", async () => {
    server.results.set(
      "PRAGMA integrity_check(20)",
      table(["integrity_check text"], [["row 1 missing"], ["row 2 missing"]]),
    );
    expect(await maintain({ operation: "check" })).toMatchObject({
      success: false,
      message: "row 1 missing\nrow 2 missing",
    });
    server.results.set("PRAGMA integrity_check(20)", table(["integrity_check text"], [["row 1 missing"]]));
    expect(await maintain({ operation: "check" })).toMatchObject({ success: false, message: "row 1 missing" });
    server.results.set("PRAGMA integrity_check(20)", table(["integrity_check text"]));
    expect((await refusalOf(maintain({ operation: "check" }))).message).toContain("not one of rqlite");
  });

  test("names its table in quotes", async () => {
    server.results.set('REINDEX main."a""b"', {});
    expect(await maintain({ operation: "reindex", target: 'a"b' })).toMatchObject({ success: true });
    expect(server.requests.map(({ path, statements }) => [path, ...statements])).toEqual([
      ["/db/execute", 'REINDEX main."a""b"'],
    ]);
  });
});

test("a REINDEX that was stopped and carried out all the same says so", async () => {
  const controller = new AbortController();
  server.routes.set("/db/execute", () => {
    controller.abort();
    return { body: { results: [{}] } };
  });
  const call = callContext({ signal: controller.signal });
  expect(await provider.maintenance?.run?.(handle, { operation: "reindex" }, call)).toMatchObject({
    success: true,
    message: "The statement had been sent when it was cancelled, and rqlite carried it out.",
  });
});

describe("the plan", () => {
  const grammar = undefined as never;

  test("is asked for of a read, and of nothing else", () => {
    expect(planStatement("sqlite-queryplan", "SELECT 1", "estimate", grammar)).toEqual({
      statement: "EXPLAIN QUERY PLAN SELECT 1",
    });
    expect(planStatement("sqlite-queryplan", "DELETE FROM t", "estimate", grammar)).toEqual({ declined: null });
    expect(() => planStatement("other", "SELECT 1", "estimate", grammar)).toThrow("sqlite-queryplan");
  });

  test("is drawn from its rows, each step below its own", () => {
    const rows = [
      { id: 3, parent: 0, notused: 0, detail: "CO-ROUTINE a" },
      { id: 5, parent: 3, notused: 0, detail: "SCAN t" },
      { id: 9, parent: 0, notused: 0, detail: "SCAN a" },
    ];
    expect(renderPlan("sqlite-queryplan", rows)?.root).toEqual({
      label: "Query Plan",
      children: [
        { label: "CO-ROUTINE a", children: [{ label: "SCAN t", children: [] }] },
        { label: "SCAN a", children: [] },
      ],
    });
    for (const none of [[], [{ id: 1 }], [{ id: "1", parent: 0, detail: "a" }]]) {
      expect(renderPlan("sqlite-queryplan", none)).toBeNull();
    }
  });
});

describe("a text of the server", () => {
  test("is told no longer than it helps", async () => {
    answering(() => ({ error: `no such table: ${"x".repeat(5_000)}` }));
    const { message } = await refusalOf(run(provider, handle, "SELECT * FROM t"));
    expect(message).toStartWith("no such table: ");
    expect(message.length).toBeLessThan(2_100);
  });

  test("is not told where it holds the password", async () => {
    const own = await provider.open(openContext(server.port, { connection: { user: "ada", password: "swordfish-9" } }));
    answering(() => ({ error: "no such table: swordfish-9" }));
    const { message } = await refusalOf(run(provider, own.handle, "SELECT * FROM t"));
    expect(message).toBe("(the server's text was withheld because it contained the configured credential).");
    await provider.close(own.handle, ctx());
  });
});

test("a statement leaves time for what is told of it, and its page is left to the host", async () => {
  server.results.set("DELETE FROM t", { rows_affected: 1 });
  const given = () => Number.parseInt(server.requests.at(-1)?.params.timeout ?? "", 10);
  const { pageApplied } = await provider.console.execute(
    handle,
    { statement: "SELECT 1", page: { unlimited: true } },
    callContext({ deadlineMs: 10_000 }),
  );
  expect(pageApplied).toBe(false);
  expect(given()).toBeWithin(9_000, 9_751);
  await run(provider, handle, "DELETE FROM t", { deadlineMs: 30_000 });
  // The answer to a write is waited for 5 seconds more, here and by the node.
  expect(given()).toBeWithin(29_000, 29_751);
});
