/** The calls beside the editor's: what each asks, where the server refuses a part or answers another form. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type FakeServer, fakeServer, type Handler, notPermitted, userOf } from "../helpers/fake-server";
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

const WRONG = "The answer is not one of Harper's operations API. Check Host and Port.";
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
  server.operations.clear();
});
afterAll(async () => {
  await provider.close(handle, ctx());
  await server.close();
});

const table = (attributes: readonly object[] = [{ attribute: "id", is_primary_key: true }], more: object = {}) => ({
  primary_key: "id",
  attributes,
  ...more,
});
const describing = (body: unknown, answer: Partial<Handler> = {}): void =>
  void server.operations.set("describe_all", { body, ...answer });
const tree = (request: object, own = handle) => treeOf(provider, own, request);

describe("the cautions of Test Connection", () => {
  async function cautions(opening: Opening = {}): Promise<Record<string, string>> {
    const own = await provider.open(openContext(server.port, opening));
    const { cautions: told = [] } = (await provider.testConnection?.check?.(own.handle, ctx())) ?? {};
    await provider.close(own.handle, ctx());
    return Object.fromEntries(told.map(({ id, text }) => [id, text]));
  }
  const READ_ONLY: Opening = { policy: { readOnly: true } };
  const dog = (rights: object) => ({ super_user: false, shop: { tables: { dog: { read: true, ...rights } } } });
  beforeEach(() => describing({ shop: { dog: table() } }));

  test("are none for a server that was tested and a user who sees a table", async () => {
    expect(await cautions()).toEqual({});
    expect(await cautions(READ_ONLY)).toEqual({});
  });

  test.each([
    ["5.2.9", true],
    ["5.3.0", false],
    ["5.4.99", false],
    ["5.30.1", true],
    ["5.5.0", true],
    ["15.4.0", true],
    ["none", true],
  ])("name the version %s where it is outside the tested ones", async (version, told) => {
    server.operations.set("registration_info", { body: { version } });
    expect(Object.keys(await cautions())).toEqual(told ? ["version-not-tested"] : []);
  });

  test("say that a user sees no table, or may not ask for them", async () => {
    for (const [answer, told] of [
      [{ body: {} }, "no-tables"],
      [{ body: { shop: {} } }, "no-tables"],
      [notPermitted("describe_all"), "tables-unknown"],
    ] as const) {
      server.operations.set("describe_all", answer);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(Object.keys(await cautions())).toEqual([told]);
    }
  });

  test("say on a read-only connection that the role may write, for each right alone", async () => {
    for (const right of ["insert", "update", "delete"]) {
      server.operations.set("user_info", userOf(dog({ [right]: true })));
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(Object.keys(await cautions(READ_ONLY))).toEqual(["role-may-write"]);
    }
    expect(await cautions()).toEqual({});
    server.operations.set("user_info", userOf(dog({ insert: false })));
    expect(await cautions(READ_ONLY)).toEqual({});
  });

  test("say on a read-only connection that the rights of the user are not known", async () => {
    server.operations.set("user_info", notPermitted("user_info"));
    expect(Object.keys(await cautions(READ_ONLY))).toEqual(["role-unknown"]);
    expect(await cautions()).toEqual({});
  });
});

describe("the tree", () => {
  test("reads a database and a table named like a member every object has", async () => {
    server.operations.set("describe_all", {
      body: `{"__proto__":{"constructor":${JSON.stringify(table())}},"b":{},"a":{}}`,
    });
    expect((await tree({ action: "containers" })).containers.map(({ name }: Loose) => name)).toEqual([
      ...["__proto__", "a", "b"],
    ]);
    const { objects } = await tree({ action: "list", container: ["__proto__"], kind: "table" });
    expect(objects).toEqual([{ path: ["__proto__", "constructor"], name: "constructor", kind: "table" }]);
  });

  test("says that a database is not there", async () => {
    describing({ shop: {} });
    for (const request of [
      { action: "count", container: ["constructor"] },
      { action: "list", container: ["gone"], kind: "table" },
      { action: "describeMany", container: ["gone"], kind: "table" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(tree(request))).toEqual({
        kind: "query",
        message: "This server has no database of this name, or this user may not see it.",
      });
    }
  });

  test("tells each attribute: its type, whether it may be empty, the key and the indexes", async () => {
    const attributes = [
      { attribute: "id", type: "ID", is_primary_key: true },
      { attribute: "a", type: "Int", nullable: false },
      { attribute: "b", nullable: true, indexed: true },
      { attribute: "v", type: "[Float]", indexed: { type: "HNSW" } },
      { attribute: "c", indexed: false },
    ];
    server.operations.set("describe_table", { body: table(attributes) });
    const { detail } = await tree({ action: "describe", path: ["shop", "dog"], kind: "table" });
    expect(detail).toEqual({
      path: ["shop", "dog"],
      columns: [
        { name: "id", type: "ID", nullable: false, isPrimary: true },
        { name: "a", type: "Int", nullable: false, isPrimary: false },
        { name: "b", type: "any", nullable: true, isPrimary: false },
        { name: "v", type: "[Float]", nullable: true, isPrimary: false },
        { name: "c", type: "any", nullable: true, isPrimary: false },
      ],
      indexes: [
        { name: "b", columns: ["b"], unique: false },
        { name: "v", columns: ["v"], unique: false },
      ],
      foreignKeys: [],
    });
    expect(JSON.parse(server.requests[0]?.text ?? "")).toMatchObject({ database: "shop", table: "dog" });
  });

  test("leaves out the one table of another form, which its own describe refuses", async () => {
    const broken = [{}, table([{ name: "id" }]), { attributes: "none" }, 7, null];
    for (const wrong of broken) {
      describing({ shop: { a: table(), b: wrong, c: table() } });
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const { details, truncated } = await tree({ action: "describeMany", container: ["shop"], kind: "table" });
      expect(details.map(({ path }: Loose) => path[1])).toEqual(["a", "c"]);
      expect(truncated).toBeUndefined();
      server.operations.set("describe_table", { body: wrong ?? "null" });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(tree({ action: "describe", path: ["shop", "b"], kind: "table" }))).message).toBe(WRONG);
    }
  });

  test("describes 10,000 tables of a database, or as many as asked for, and says so", async () => {
    describing({ shop: Object.fromEntries(Array.from({ length: 10_001 }, (_, at) => [`t${at}`, table()])) });
    const { details, truncated } = await tree({ action: "describeMany", container: ["shop"], kind: "table" });
    expect(details).toHaveLength(10_000);
    expect(truncated).toEqual({ limit: 10_000, reason: "Only the first 10,000 of 10,001 were read." });
    const few = await tree({ action: "describeMany", container: ["shop"], kind: "table", limit: 2 });
    expect([few.details.length, few.truncated.limit]).toEqual([2, 2]);
    expect(server.requests).toHaveLength(2);
  });

  test("takes no answer of another form", async () => {
    for (const body of [[], { shop: [] }, { shop: 1 }, "no JSON"]) {
      describing(body);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect((await refusalOf(tree({ action: "containers" }))).message).toBe(WRONG);
    }
  });
});

describe("the source of a table", () => {
  const source = async () =>
    (await provider.objects?.source?.(handle, { path: ["shop", "dog"], kind: "table" }, ctx()))?.parts[0] as Loose;

  test("is what the server says of it, every digit kept", async () => {
    server.operations.set("describe_table", { body: '{"name":"dog","last":[9007199254740993,"a"]}' });
    expect((await source()).text).toContain("9007199254740993");
    expect((await source()).text).not.toContain('"9007199254740993"');
  });

  test("is shown up to a million characters, and says so", async () => {
    server.operations.set("describe_table", { body: { name: "x".repeat(1_000_001) } });
    const part = await source();
    expect(part.text.length).toBeLessThanOrEqual(1_000_000);
    expect(part.truncated).toBeDefined();
  });

  test("is refused where the server refuses it", async () => {
    server.operations.set("describe_table", { status: 404, body: { error: "Table 'shop.dog' does not exist" } });
    expect(await refusalOf(source())).toEqual({ kind: "query", message: "Table 'shop.dog' does not exist." });
  });
});

describe("the overview", () => {
  const idsOf = ({ metrics }: Loose) => metrics.map(({ id }: Loose) => id);

  test("of a user who is no super user holds the tables, and asks for no more", async () => {
    server.operations.set("user_info", userOf({ super_user: false }));
    const own = await provider.open(openContext(server.port));
    server.requests.length = 0;
    describing({ shop: { dog: table([{ attribute: "a", indexed: true }]), odd: 7 }, empty: {} });
    const shown = await panelOf(provider, own.handle, "overview");
    expect(shown).toMatchObject({ version: "5.4.6", uptime: "N/A", tableCount: 2, indexCount: 1 });
    expect(shown.metrics).toEqual([{ id: "databases", label: "Databases", value: 2 }]);
    expect(server.requests.map(({ operation }) => operation)).toEqual(["describe_all"]);
    await provider.close(own.handle, ctx());
  });

  test("leaves out what is no figure and no version", async () => {
    server.operations.set("system_information", {
      body: { time: { process_uptime: "long" }, memory: { rss: -1 }, system: { node_version: "24\n<b>" } },
    });
    const shown = await panelOf(provider, handle, "overview");
    expect(shown.uptime).toBe("N/A");
    expect(idsOf(shown)).toEqual(["databases"]);
  });

  test.each([
    [0.4, "0s"],
    [59, "59s"],
    [97_445, "1d 3h"],
    [7_205, "2h 0m"],
  ])("tells the time the server has been up: %d s", async (seconds, told) => {
    server.operations.set("system_information", { body: { time: { process_uptime: seconds } } });
    expect((await panelOf(provider, handle, "overview")).uptime).toBe(told);
  });
});

test("the tables are the largest 500, with the rows the server counts", async () => {
  const tables = Object.fromEntries(
    Array.from({ length: 501 }, (_, at) => [`t${at}`, table([], { table_size: at, record_count: at * 2 })]),
  );
  describing({ shop: { ...tables, unknown: {} } });
  const shown = await panelOf(provider, handle, "tables");
  expect(shown).toHaveLength(500);
  expect(shown[0]).toMatchObject({ schemaName: "shop", tableName: "t500", rowCount: 1_000, totalSizeBytes: 500 });
  describing({ shop: { unknown: {} } });
  expect(await panelOf(provider, handle, "tables")).toEqual([
    { schemaName: "shop", tableName: "unknown", totalSizeBytes: 0, totalSize: "N/A" },
  ]);
  expect(server.requests.at(-1)?.text).toBe('{"operation":"describe_all"}');
});

test("a kind or a panel the manifest does not offer is refused", async () => {
  await expect(tree({ action: "describe", path: ["shop", "dog"], kind: "view" })).rejects.toThrow();
  await expect(panelOf(provider, handle, "storage" as never)).rejects.toThrow();
  expect(server.requests).toEqual([]);
});

describe("a text of the server", () => {
  test("is told no longer than it helps", async () => {
    server.operations.set("sql", { status: 404, body: { error: `Table '${"x".repeat(5_000)}' does not exist` } });
    const { message } = await refusalOf(run(provider, handle, "SELECT * FROM t"));
    expect(message).toStartWith("Table 'x");
    expect(message.length).toBeLessThan(2_100);
  });

  test("is not told where it holds the password", async () => {
    const answers = { sql: { status: 400, body: { error: "Invalid SQL at: swordfish-9" } } };
    const other = await fakeServer({ operations: answers, signIn: btoa("ada:swordfish-9") });
    const own = await provider.open(openContext(other.port, { connection: { user: "ada", password: "swordfish-9" } }));
    const { message } = await refusalOf(run(provider, own.handle, "SELECT * FROM t"));
    expect(message).toBe("(the server's text was withheld because it contained the configured credential).");
    await provider.close(own.handle, ctx());
    await other.close();
  });
});
