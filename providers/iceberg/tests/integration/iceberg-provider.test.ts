/** Every call of the record as Studio's host sends it, against an in-process catalog. */
import { describe, expect, test } from "bun:test";
import { PREFIX } from "../helpers/catalog-server";
import { TOKEN, WITH_OAUTH, WITH_TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { table, view } from "../helpers/metadata";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";

const WITH_WAREHOUSE = { connection: { warehouse: "main" } };

const values = async (from: TestSession, statement: string) =>
  Object.fromEntries((await from.run(statement)).rows.map(({ property, name, value }) => [property ?? name, value]));

describe("the editor", () => {
  test("lists the namespaces, and what one holds", async () => {
    const one = await session();
    one.asked();
    expect((await one.run("list")).rows).toEqual([
      { kind: "namespace", name: "logs" },
      { kind: "namespace", name: "shop" },
    ]);
    expect((await one.run("pyiceberg list shop")).rows).toEqual([
      { kind: "namespace", name: "shop.eu" },
      { kind: "table", name: "shop.empty" },
      { kind: "table", name: "shop.orders" },
      { kind: "view", name: "shop.big" },
    ]);
    expect(one.asked().toSorted()).toEqual([
      `GET /v1/${PREFIX}/namespaces/shop/tables?pageToken=&pageSize=1000`,
      `GET /v1/${PREFIX}/namespaces/shop/views?pageToken=&pageSize=1000`,
      `GET /v1/${PREFIX}/namespaces?pageToken=&pageSize=1000`,
      `GET /v1/${PREFIX}/namespaces?parent=shop&pageToken=&pageSize=1000`,
    ]);
    expect((await one.run("list-views shop")).rows).toEqual([{ kind: "view", name: "shop.big" }]);
    const nothing = await one.run("list logs");
    expect(nothing.rows).toEqual([]);
    expect(nothing.notices).toEqual([
      "This namespace has no table, no view and no namespace below it that this sign-in may see.",
    ]);
  });

  test("describes a table, in the order of the document", async () => {
    const one = await session();
    const { rows, notices, end } = await one.run("describe shop.orders");
    expect(rows.map(({ property, value }) => [property, value])).toEqual([
      ["kind", "table"],
      ["name", "shop.orders"],
      ["table_uuid", "0f1a7f6e-0000-4000-8000-000000000001"],
      ["format_version", 2],
      ["location", "s3://lake/shop/orders"],
      ["metadata_location", "s3://lake/shop/orders/metadata/v3.json"],
      ["last_write", "2027-01-01T13:12:12.284Z"],
      ["last_operation", "append"],
      ["current_snapshot_id", 1_002],
      ["records", 9],
      ["data_files", 3],
      ["files_size_bytes", "9007199254740993"],
      ["columns", 6],
      ["current_schema_id", 1],
      ["schemas", 2],
      ["partitioning", "days(placed), bucket(16, id)"],
      ["sort_order", "placed desc nulls-last"],
      ["branches", "main"],
      ["comment", "the orders"],
    ]);
    expect(notices).toEqual([]);
    expect(end).toEqual({ rowCount: 19 });
  });

  test("describes a view and a namespace by asking for a table first", async () => {
    const one = await session();
    one.asked();
    expect(await values(one, "describe shop.big")).toEqual({
      kind: "view",
      name: "shop.big",
      view_uuid: "0f1a7f6e-0000-4000-8000-000000000002",
      format_version: 1,
      location: "s3://lake/shop/big",
      current_version_id: 2,
      created_at: "2027-01-01T13:12:10.284Z",
      default_namespace: "shop",
      dialects: "spark, trino",
      columns: 1,
      comment: "the big ones",
    });
    expect(one.asked()).toHaveLength(2);
    expect(await values(one, "describe shop.eu")).toEqual({ kind: "namespace", name: "shop.eu", properties: 0 });
    expect(one.asked()).toHaveLength(3);
    expect(await values(one, "describe shop")).toMatchObject({ location: "s3://lake/shop", properties: 2 });
    expect(one.asked()).toHaveLength(1);
    expect(await refusalOf(one.run("describe shop.nothing"))).toEqual({
      kind: "query",
      message: "There is no table, view or namespace shop.nothing, or this sign-in may not see it.",
    });
    expect(await refusalOf(one.run("describe --entity table shop.nothing"))).toEqual({
      kind: "query",
      message: "The table shop.nothing does not exist, or this sign-in may not see it.",
    });
  });

  test("says of a table without a snapshot that nothing was written", async () => {
    const one = await session();
    expect(await values(one, "describe shop.empty")).toMatchObject({
      last_write: "never, or its snapshot is no longer kept",
    });
    expect((await one.run("snapshots shop.empty")).notices).toEqual([
      "This table has no snapshot: nothing was written to it yet.",
    ]);
  });

  test("shows the schema with nested fields in rows of their own, and an older one", async () => {
    const one = await session();
    const { rows } = await one.run("schema shop.orders");
    expect(rows.map(({ id, name, type, required, identifier }) => [id, name, type, required, identifier])).toEqual([
      [1, "id", "long", true, true],
      [2, "placed", "timestamptz", false, false],
      [3, "price", "decimal(10, 2)", false, false],
      [4, "customer", "struct<city: string>", false, false],
      [5, "customer.city", "string", false, false],
      [6, "tags", "list<string>", false, false],
      [7, "tags.element", "string", true, false],
      [8, "extra", "map<string, int>", false, false],
      [9, "extra.key", "string", true, false],
      [10, "extra.value", "int", false, false],
    ]);
    expect(rows[2]).toMatchObject({ write_default: "0.00", initial_default: null });
    expect((await one.run("schema shop.orders --id 0")).rows).toHaveLength(1);
    expect(await refusalOf(one.run("schema --id=7 shop.orders"))).toEqual({
      kind: "query",
      message: "The table has no schema 7. It has 0, 1.",
    });
  });

  test("shows the partitioning and the branches", async () => {
    const tags = { old: { "snapshot-id": 1_000, type: "tag", "max-ref-age-ms": 5 } };
    const main = { main: { "snapshot-id": 1_002, type: "branch" } };
    const one = await session({ world: { shop: { tables: { orders: table(3, { refs: { ...tags, ...main } }) } } } });
    expect((await one.run("spec shop.orders")).rows).toEqual([
      { spec_id: 1, current: true, field_id: 1000, source: "placed", transform: "day", name: "placed_day" },
      { spec_id: 1, current: true, field_id: 1001, source: "id", transform: "bucket[16]", name: "id_bucket" },
    ]);
    const { rows } = await one.run("list-refs shop.orders");
    expect(rows.map(({ name, type, snapshot_id, written_at }) => [name, type, snapshot_id, written_at])).toEqual([
      ["main", "branch", 1_002, "2027-01-01T13:12:12.284Z"],
      ["old", "tag", 1_000, "2027-01-01T13:12:10.284Z"],
    ]);
    expect((await one.run("list-refs --type tag shop.orders")).rows).toMatchObject([
      { name: "old", max_ref_age_ms: 5 },
    ]);
    expect((await one.run("snapshots shop.orders")).rows.map(({ refs }) => refs)).toEqual(["main", null, "old"]);
  });

  test("shows the snapshots newest first, and the history", async () => {
    const one = await session();
    one.asked();
    const { rows, notices } = await one.run("snapshots shop.orders");
    expect(rows.map(({ snapshot_id, parent_id }) => [snapshot_id, parent_id])).toEqual([
      [1_002, 1_001],
      [1_001, 1_000],
      [1_000, null],
    ]);
    expect(rows[0]).toMatchObject({
      operation: "append",
      added_records: 3,
      total_files_size: "9007199254740993",
      manifest_list: "s3://lake/shop/orders/metadata/snap-1002.avro",
      summary: { operation: "append", "added-records": "3" },
    });
    expect(notices).toEqual([]);
    expect(one.asked()).toEqual([`GET /v1/${PREFIX}/namespaces/shop/tables/orders?snapshots=all`]);
    expect((await one.run("history shop.orders")).rows[2]).toEqual({
      made_current_at: "2027-01-01T13:12:10.284Z",
      snapshot_id: 1_000,
      parent_id: null,
      is_current_ancestor: true,
    });
  });

  test("keeps every digit of an id past 2^53", async () => {
    const text = JSON.stringify(table(1))
      .replaceAll(":1000,", ":9007199254740993,")
      .replaceAll(":1000}", ":9007199254740993}");
    const one = await session({ world: { shop: { tables: { orders: {} } } } });
    one.server.take = ({ path }) => (path.endsWith("/orders") ? { body: text } : undefined);
    expect((await one.run("snapshots shop.orders")).rows).toMatchObject([
      { snapshot_id: "9007199254740993", refs: "main" },
    ]);
    expect((await one.run("list-refs shop.orders")).rows).toMatchObject([
      { snapshot_id: "9007199254740993", written_at: "2027-01-01T13:12:10.284Z" },
    ]);
  });

  test("shows a documented property and withholds any other", async () => {
    const properties = {
      owner: "ada",
      "s3.secret-access-key": "planted-secret",
      "write.metadata.path": "s3://k:s@b/x",
    };
    const one = await session({ world: { shop: { properties, tables: { orders: table(1, { properties }) } } } });
    const { rows, notices } = await one.run("properties get table shop.orders");
    expect(rows).toEqual([
      { name: "owner", value: "ada" },
      { name: "s3.secret-access-key", value: "(withheld)" },
      { name: "write.metadata.path", value: "(withheld)" },
    ]);
    expect(notices).toEqual([
      "The value of 1 property is withheld, because its name is not among those Iceberg documents, and it may be a credential.",
      "An address is withheld where it holds a query, a fragment or a password, which may be a credential.",
    ]);
    expect((await one.run("properties get table shop.orders owner")).rows).toEqual([{ name: "owner", value: "ada" }]);
    expect((await one.run("properties get namespace shop s3.secret-access-key")).rows).toEqual([
      { name: "s3.secret-access-key", value: "(withheld)" },
    ]);
    expect(await refusalOf(one.run("properties get table shop.orders none"))).toMatchObject({
      kind: "query",
      message: "The table shop.orders has no property none.",
    });
  });

  test("refuses what is no command before a request is sent", async () => {
    const one = await session();
    one.asked();
    expect(await refusalOf(one.run("SELECT * FROM shop.orders"))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "This editor reads the metadata of a catalog and no rows. Write list, or describe shop.orders. Nothing was sent.",
    });
    expect(one.asked()).toEqual([]);
  });

  test("goes on behind a page without asking again", async () => {
    const one = await session({ world: { shop: { tables: { orders: table(1_234) } } } });
    one.asked();
    const ids: unknown[] = [];
    for (let offset = 0; ; offset += 500) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another, as "Load more" asks for them.
      const { rows } = await one.run("snapshots shop.orders", { limit: 500, offset });
      ids.push(...rows.map(({ snapshot_id }) => snapshot_id));
      if (rows.length < 500) break;
    }
    expect(ids).toEqual(Array.from({ length: 1_234 }, (_, at) => 2_233 - at));
    expect(one.asked()).toHaveLength(1);
  });

  test("a cancel ends its run", async () => {
    const one = await session();
    const held = Promise.withResolvers<void>();
    one.server.take = () => {
      held.resolve();
      return null;
    };
    const run = refusalOf(one.run("snapshots shop.orders", undefined, "a"));
    await held.promise;
    expect(await one.provider.console?.cancel?.(one.handle, { runId: "a" }, callContext())).toEqual({
      cancelled: true,
    });
    expect(await run).toEqual({ kind: "cancelled", message: "The request was cancelled." });
  });
});

describe("the tree", () => {
  const tree = (from: TestSession, request: object) =>
    from.provider.objects?.tree?.(from.handle, request as never, callContext()) as Promise<never>;

  test("has every namespace by its whole name, and what one holds", async () => {
    const one = await session();
    expect(await tree(one, { action: "containers" })).toEqual({
      containers: [
        { path: ["logs"], name: "logs", level: 0 },
        { path: ["shop"], name: "shop", level: 0 },
        { path: ["shop.eu"], name: "shop.eu", level: 0 },
      ],
    } as never);
    expect(await tree(one, { action: "count", container: ["shop"] })).toEqual({
      counts: { table: { count: 2 }, view: { count: 1 } },
    } as never);
    expect(await tree(one, { action: "list", container: ["shop.eu"], kind: "table" })).toEqual({
      objects: [{ path: ["shop.eu", "orders"], name: "orders", kind: "table" }],
    } as never);
    expect(await tree(one, { action: "describe", path: ["shop", "orders"], kind: "table" })).toMatchObject({
      detail: {
        columns: [
          { name: "id", type: "long", nullable: false, isPrimary: true },
          { name: "placed", nullable: true },
          { name: "price", defaultValue: "0.00" },
          { name: "customer", type: "struct<city: string>" },
          {},
          {},
        ],
      },
    } as never);
    expect(await tree(one, { action: "describeMany", container: ["shop"], kind: "view" })).toMatchObject({
      details: [{ path: ["shop", "big"], columns: [{ name: "id" }] }],
    } as never);
  });

  test("says that the time of the call was over, and not that the server was slow", async () => {
    const world = Object.fromEntries(Array.from({ length: 100 }, (_, at) => [`n${at}`, {}]));
    const one = await session({ world });
    const answers = new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), 600_000).unref();
    });
    let asked = 0;
    one.server.take = () => {
      asked += 1;
      return asked > 20 ? (answers as Promise<never>) : undefined;
    };
    const call = one.provider.objects?.tree?.(one.handle, { action: "containers" }, callContext({ deadlineMs: 1_000 }));
    expect(await refusalOf(call)).toEqual({
      kind: "timeout",
      message: expect.stringMatching(/^The time of this call was over after \d\d requests to the catalog\.$/) as string,
    });
  });

  test("shows the metadata of a table without its storage keys, and the SQL of a view", async () => {
    const keyed = { ...table(3), config: { "s3.secret-access-key": "planted-secret" } };
    const one = await session({ world: { shop: { tables: { orders: keyed }, views: { big: view() } } } });
    const source = (path: readonly string[], kind: string) =>
      one.provider.objects?.source?.(one.handle, { path, kind } as never, callContext());
    const shown = await source(["shop", "orders"], "table");
    expect(shown?.parts.map(({ label }) => label)).toEqual(["Metadata", "Schema"]);
    const text = JSON.stringify(shown);
    expect(text).not.toContain("planted");
    expect(text).not.toContain("snapshot-log");
    const first = shown?.parts[0] as unknown as { readonly text: string };
    expect(JSON.parse(first.text).metadata.snapshots).toMatchObject([{ "snapshot-id": 1_002 }]);
    const sql = await source(["shop", "big"], "view");
    expect(sql?.parts.map(({ label }) => label)).toEqual(["SQL (spark)", "SQL (trino)", "Metadata"]);
    expect(sql?.parts[0]).toMatchObject({ text: "SELECT id FROM orders", origin: "stored" });
  });
});

describe("the opening", () => {
  test("dials Host alone, whatever address the catalog names, and only through Studio's own service", async () => {
    const egress = loopbackEgress();
    const other = await session();
    other.asked();
    const config = { overrides: { prefix: PREFIX, uri: `http://127.0.0.1:${other.server.port}` } };
    const one = await session({ connection: { host: "lake.example" }, egress, server: { config } });
    await one.run("describe shop.orders");
    expect(other.asked()).toEqual([]);
    expect(new Set(egress.asked)).toEqual(new Set(["lake.example"]));

    const refusal = new Error("This address is refused by this deployment's policy.");
    const refused = await refusalOf(session({ egress: throwingEgress(refusal) }));
    expect(refused.message).toBe(refusal.message);
  });

  const opens = (fixture: Parameters<typeof session>[0]) => refusalOf(session(fixture));

  test("tells a wrong warehouse from a wrong path, and one that is missing", async () => {
    expect(await opens({ connection: { warehouse: "other" } })).toEqual({
      kind: "config",
      message: "The catalog has no warehouse other, or this sign-in may not use it.",
    });
    expect(await opens({ connection: { warehouse: "main", apiPath: "/wrong" } })).toEqual({
      kind: "connection",
      message: "Nothing answers as an Iceberg REST catalog at /wrong. Check Host, Port and Path prefix.",
    });
    expect(await opens({ connection: { apiPath: "/wrong" } })).toMatchObject({ kind: "connection" });
    const asks = ({ query, path }: { query: URLSearchParams; path: string }) => {
      if (path !== "/v1/config" || query.get("warehouse") === "main") return undefined;
      return { status: query.has("warehouse") ? 404 : 400, body: "" };
    };
    expect(await opens({ taken: asks })).toEqual({
      kind: "config",
      message: "This catalog asks for a warehouse. Fill in Warehouse.",
    });
  });

  test("says what a web server and a server that is down are", async () => {
    expect(await opens({ taken: () => ({ body: "<html></html>" }) })).toMatchObject({
      kind: "connection",
      message: "Nothing answers as an Iceberg REST catalog at this address. Check Host, Port and Path prefix.",
    });
    expect(await opens({ taken: () => ({ status: 503, body: "" }) })).toMatchObject({
      kind: "database",
      message: "The catalog takes no request at this moment. Run it again later.",
    });
  });

  test("says what is wrong with each sign-in", async () => {
    const accepts = (authorization: string | undefined) => authorization === `Bearer ${TOKEN}`;
    expect(await opens({ server: { accepts } })).toEqual({
      kind: "authentication",
      message: "The catalog asks for a sign-in. Choose one under Sign-in.",
    });
    expect(await opens({ server: { accepts }, connection: { ...WITH_TOKEN, password: "another" } })).toEqual({
      kind: "authentication",
      message: "The catalog refused the token: it is wrong or has expired.",
    });
    const one = await session({ server: { accepts }, connection: WITH_TOKEN });
    expect((await one.run("list")).rows).toHaveLength(2);
  });

  test("gets a token with client credentials, and another when the catalog refuses it", async () => {
    const one = await session({
      connection: WITH_OAUTH,
      server: { accepts: (authorization) => authorization !== undefined },
    });
    expect(one.server.tokens).toHaveLength(1);
    expect((await one.run("list")).rows).toHaveLength(2);
    expect(one.server.tokens).toHaveLength(1);
    one.server.accepts = (authorization) => authorization === `Bearer ${one.server.tokens[1]}`;
    expect((await one.run("list")).rows).toHaveLength(2);
    expect(one.server.tokens).toHaveLength(2);
  });
});

test("health asks one small question, and Test Connection says what it saw", async () => {
  const one = await session(WITH_WAREHOUSE);
  one.asked();
  expect(await one.provider.health?.(one.handle, callContext())).toMatchObject({
    description: "Iceberg REST catalog, warehouse main",
  });
  expect(one.asked()).toEqual([`GET /v1/${PREFIX}/namespaces?pageToken=&pageSize=1`]);
  const checked = await one.provider.testConnection?.check?.(one.handle, callContext());
  expect(checked?.cautions?.map(({ id }) => id)).toEqual(["no-sign-in"]);
});
