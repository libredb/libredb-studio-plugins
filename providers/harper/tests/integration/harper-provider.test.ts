/** The served record, on the answers two releases of Harper gave to the package's own calls (captures.ts). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { captured, everyCall, parsedTexts, replay, STATEMENTS, VERSIONS } from "../helpers/captured";
import { differences } from "../helpers/corpus";
import type { FakeServer } from "../helpers/fake-server";
import {
  callContext,
  type Handle,
  type Loose,
  openContext,
  panelOf,
  refusalOf,
  run,
  served,
  treeOf,
} from "../helpers/served";

const provider = served();
const ctx = () => callContext();

describe.each(VERSIONS)("Harper %s", (version) => {
  let server: FakeServer;
  let handle: Handle;
  beforeAll(async () => {
    server = await replay(version);
    ({ handle } = await provider.open(openContext(server.port)));
  });
  afterAll(async () => {
    await provider.close(handle, ctx());
    await server.close();
  });
  const execute = (statement: string) => run(provider, handle, statement);
  const tree = (request: object) => treeOf(provider, handle, request);
  const said = async (statement: string) => refusalOf(execute(statement));

  test("shows each value as the server sent it, every digit kept", async () => {
    const { columns = [], rows, warnings } = await execute(STATEMENTS.typed);
    const cell = (id: string, name: string) =>
      rows.find((row) => row[columns.indexOf("id")] === id)?.[columns.indexOf(name)];
    expect(rows).toHaveLength(5);
    expect([cell("b1", "b"), cell("b2", "b"), cell("p", "b"), cell("y1", "b")]).toEqual([
      ...[BigInt("9223372036854775807"), "-123456789012345678901234567890", 12, null],
    ]);
    expect(cell("p", "d")).toBe("2026-12-29T10:11:12.345Z");
    expect(cell("p", "a")).toEqual({ x: [1, null] });
    expect(cell("y1", "y")).toEqual(new TextEncoder().encode("hello"));
    expect(warnings).toEqual([]);
  });

  test("tells a name in another case, and shows an empty result as one", async () => {
    expect(await execute(STATEMENTS.wrongCase)).toMatchObject({
      columns: [],
      rows: [[], [], []],
      warnings: ["No row holds an attribute of these names. Harper compares names by case."],
    });
    expect(await execute(STATEMENTS.none)).toMatchObject({ columns: [], rows: [], warnings: [] });
    expect((await execute(STATEMENTS.count)).rows).toEqual([[3]]);
    expect((await execute(STATEMENTS.joined)).rows).toHaveLength(2);
  });

  test("answers a page by the key, without the rows in front of it", async () => {
    const { rows, columns, pageApplied } = await run(provider, handle, "SELECT * FROM shop.dog", {
      page: { offset: 2, limit: 2 },
    });
    expect(columns).toEqual(expect.arrayContaining(["id", "name", "age"]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Bo");
    expect(pageApplied).toBe(true);
    expect(server.sent()).toContain("SELECT * FROM shop.dog ORDER BY `id` LIMIT 4");
  });

  test("tells the changed rows of a write, and those it left out", async () => {
    expect(await execute(STATEMENTS.insert)).toMatchObject({ rows: [], changed: 2, warnings: [], pageApplied: false });
    expect(await execute(STATEMENTS.again)).toMatchObject({
      changed: 1,
      warnings: ["1 row was left out: a row with its key exists."],
    });
    expect(await execute(STATEMENTS.update)).toMatchObject({ changed: 1, warnings: [] });
    expect(await execute(STATEMENTS.noUpdate)).toMatchObject({ changed: 0, warnings: [] });
    expect(await execute(STATEMENTS.delete)).toMatchObject({ changed: 1, warnings: [] });
  });

  test("tells the server's own refusal of a statement", async () => {
    expect(await said(STATEMENTS.gone)).toEqual({ kind: "query", message: "Table 'shop.gone' does not exist." });
    expect(await said(STATEMENTS.noDatabase)).toEqual({ kind: "query", message: "database 'gone' does not exist." });
    expect((await said(STATEMENTS.unquoted)).message).toStartWith("Invalid SQL at:");
    const failed = await said(STATEMENTS.comma);
    expect(failed.kind).toBe("database");
    expect(failed.message).toContain("a form of SELECT its documents do not list, answers so.");
  });

  test("lists, counts and describes the tables", async () => {
    const { containers } = await tree({ action: "containers" });
    expect(containers.filter(({ name }: Loose) => name !== "data")).toEqual(
      ["empty", "my data", "shop"].map((name) => ({ path: [name], name, level: 0 })),
    );
    const { objects } = await tree({ action: "list", container: ["shop"], kind: "table" });
    expect(objects.map(({ path }: Loose) => path.join("/"))).toEqual([
      ...["shop/dog", "shop/item", "shop/made", "shop/typed"],
    ]);
    expect((await tree({ action: "count", container: ["empty"] })).counts).toEqual({ table: { count: 0 } });
    const { detail } = await tree({ action: "describe", path: ["shop", "item"], kind: "table" });
    expect(detail.columns).toContainEqual({ name: "id", type: "any", nullable: false, isPrimary: true });
    expect(detail.columns).toContainEqual({ name: "odd name", type: "any", nullable: true, isPrimary: false });
    expect(detail.indexes).toContainEqual({ name: "price", columns: ["price"], unique: false });
    const { details, truncated } = await tree({ action: "describeMany", container: ["shop"], kind: "table" });
    expect(details.map(({ path }: Loose) => path[1])).toEqual(["dog", "item", "made", "typed"]);
    expect(details[3].columns.find(({ name }: Loose) => name === "b").type).toBe("BigInt");
    expect(truncated).toBeUndefined();
  });

  test("shows what the server says of a table as its source", async () => {
    const source = await provider.objects?.source?.(handle, { path: ["shop", "typed"], kind: "table" }, ctx());
    const part = source?.parts[0] as Loose;
    expect(part).toMatchObject({ language: "json", form: "partial", origin: "rendered" });
    expect(JSON.parse(part.text)).toMatchObject({ schema: "shop", name: "typed", schema_defined: true });
  });

  test("answers its panels, its health and what its test tells", async () => {
    expect((await provider.health(handle, ctx())).description).toBe(`Harper ${version}`);
    const overview = await panelOf(provider, handle, "overview");
    expect(overview).toMatchObject({ version, tableCount: 5, maxConnections: 0 });
    expect(overview.uptime).not.toBe("N/A");
    expect(overview.indexCount).toBeGreaterThan(3);
    const metrics = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
    expect(metrics.memory).toBeGreaterThan(1_048_576);
    expect(metrics.node).toMatch(/^24\./);
    const tables = await panelOf(provider, handle, "tables");
    expect(tables.map(({ tableName }: Loose) => tableName).toSorted()).toEqual([
      ...["a.b c", "dog", "item", "made", "typed"],
    ]);
    expect(tables.find(({ tableName }: Loose) => tableName === "dog")).toMatchObject({
      schemaName: "shop",
      rowCount: 3,
    });
    expect(await provider.testConnection?.check?.(handle, ctx())).toEqual({ cautions: [] });
  });

  test("asks for nothing that was not captured from the server, and never for a write twice", async () => {
    server.requests.length = 0;
    await everyCall(provider, handle);
    const asked = server.requests.map(({ text }) => text);
    expect(asked.filter((text) => captured(version).answers[text] === undefined)).toEqual([]);
    const writes = server.sent().filter((statement) => /^(?:INSERT|UPDATE|DELETE)/.test(statement));
    expect(writes).toEqual([
      ...[STATEMENTS.insert, STATEMENTS.again, STATEMENTS.update, STATEMENTS.noUpdate, STATEMENTS.delete],
    ]);
  });

  test("reads a text as the server's own parser does", () => {
    const texts = parsedTexts(version);
    expect(texts.length).toBeGreaterThan(500);
    const other = texts.filter(([statement, parsed]) => differences(statement, parsed).length > 0);
    expect(other).toEqual([]);
  });
});
