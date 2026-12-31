/** The tree and the sources over what each version was captured to answer, and over names and answers that are odd. */
import { describe, expect, test } from "bun:test";
import type { Send } from "../../src/client";
import { TimeplusError } from "../../src/errors";
import { countObjects, describeAll, describeOne, kindOf, listDatabases, listObjects } from "../../src/objects";
import { refusalOf } from "../../src/refusals";
import { readSource } from "../../src/source";
import { captured, scripted, VERSIONS } from "../helpers/captures";

const replay =
  (version: string): Send =>
  async ({ sql }) => {
    const { status, text } = captured(version, sql);
    if (status !== 200) throw refusalOf({ status, text }, { secretForms: [], signedIn: true });
    return { body: JSON.parse(text), bytes: 1 };
  };
const IN = ["default"];

describe.each(VERSIONS)("the tree of Proton %s", (version) => {
  const send = replay(version);

  test("lists the databases, and the one a name without one is in", async () => {
    const found = await listDatabases(send);
    expect(found.find(({ isSessionDefault }) => isSessionDefault)?.path).toEqual(["default"]);
    expect(found.map(({ name }) => name)).toContain("shop");
    expect(found.map(({ name }) => name)).not.toContain("system");
  });

  test("counts what it lists", async () => {
    const counts = await countObjects(send, IN);
    for (const [kind, count] of Object.entries(counts)) {
      // oxlint-disable-next-line no-await-in-loop -- one kind after the other.
      expect(count).toEqual({ count: (await listObjects(send, IN, kindOf(kind))).length });
    }
    expect(counts).toMatchObject({ external_stream: { count: 2 }, dictionary: { count: 2 }, function: { count: 2 } });
  });

  test("says of an object what it is", async () => {
    const said = async (kind: "stream" | "view" | "function" | "materialized_view") =>
      Object.fromEntries((await listObjects(send, IN, kind)).map(({ name, status }) => [name, status]));
    expect(await said("stream")).toMatchObject({
      ...{ devices: undefined, prices: "versioned_kv", changes: "changelog_kv", clog: "changelog", rnd: "random" },
      'we ird."name': undefined,
    });
    expect(await said("view")).toMatchObject({ v_live: "waits for new rows", v_two: undefined, v_hot: undefined });
    expect(await said("function")).toEqual({ plus_one: "SQL", twice: "JavaScript" });
    expect(await said("materialized_view")).toEqual({ mv_own: undefined, mv_site: undefined });
  });

  test("describes the objects of a kind at once as it does one", async () => {
    const { details, truncated } = await describeAll(send, IN, "stream");
    expect(truncated).toBeUndefined();
    const prices = details.find(({ path }) => path[1] === "prices");
    expect(prices).toEqual(await describeOne(send, ["default", "prices"]));
    expect(prices?.columns.slice(0, 2)).toEqual([
      { name: "sku", type: "string", nullable: false, isPrimary: true },
      { name: "price", type: "decimal(18, 4)", nullable: false, isPrimary: false },
    ]);
    const devices = details.find(({ path }) => path[1] === "devices");
    expect(devices?.columns.find(({ name }) => name === "site")).toMatchObject({ nullable: true, defaultValue: "'x'" });
    expect(devices?.columns.every(({ isPrimary }) => !isPrimary)).toBe(true);
    expect(await describeAll(send, IN, "function")).toEqual({ details: [] });
  });

  test("shows the source of each, without a password of any", async () => {
    let read = 0;
    for (const kind of ["stream", "external_stream", "view", "materialized_view", "dictionary", "function"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one kind after the other.
      for (const { path, name } of await listObjects(send, IN, kind)) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const [part] = (await readSource(send, path, kind)).parts;
        const { text = "", form } = part as { text?: string; form?: string };
        expect(text).toStartWith("CREATE ");
        expect(text).not.toContain("seed-secret");
        expect(form).toBe(["ext_far", "d_web"].includes(name) ? "partial" : "complete");
        read += 1;
      }
    }
    expect(read).toBeGreaterThan(20);
  });
});

describe("another answer", () => {
  test("names stand in every statement as names", async () => {
    const { send, asked } = scripted(() => ({ columns: ["name", "table", "type"], rows: [["it's", "it's", "int8"]] }));
    await describeOne(send, ["d\\b", "it's"]);
    for (const sql of asked) expect(sql).toContain("database = 'd\\\\b' AND");
    expect(asked.join("\n")).toContain("name = 'it\\'s'");
    await readSource(send, ['a"b', "c`d"], "view");
    expect(asked.at(-1)).toBe('SHOW CREATE STREAM "a\\"b"."c`d"');
  });

  test("the first of many are described, and that is said", async () => {
    const { send, asked } = scripted(() => ({
      columns: ["name", "engine"],
      rows: ["a", "b", "c"].map((name) => [name, "View"]),
    }));
    const { details, truncated } = await describeAll(send, IN, "view", 2);
    expect(details.map(({ path }) => path[1])).toEqual(["a", "b"]);
    expect(truncated).toEqual({ limit: 2, reason: "Only the first 2 were read." });
    expect(asked[1]).toContain("table IN ('a', 'b') ");
  });

  test("an object that is not there is one sentence", async () => {
    const { send } = scripted(() => ({ columns: ["name"], rows: [] }));
    await expect(describeOne(send, ["a", "b"])).rejects.toThrow("This database has no object of this name.");
    const refusing: Send = () => Promise.reject(new TimeplusError("query", "It is gone.", { code: 60 }));
    expect((await readSource(refusing, ["a", "b"], "stream")).parts).toEqual([
      { id: "definition", label: "Definition", unavailable: "It is gone." },
    ]);
    const lost: Send = () => Promise.reject(new TimeplusError("connection", "Gone."));
    await expect(readSource(lost, ["a", "b"], "stream")).rejects.toThrow("Gone.");
    await expect(
      readSource(scripted(() => ({ columns: ["a"], rows: [[1]] })).send, ["a", "b"], "view"),
    ).rejects.toThrow("is not one of Timeplus Proton");
  });

  test("a definition that cannot be read safely is not shown", async () => {
    const { send } = scripted(() => ({
      columns: ["statement"],
      rows: [["CREATE EXTERNAL STREAM a (b int8) password='x'"]],
    }));
    const [part] = (await readSource(send, ["a", "b"], "external_stream")).parts;
    expect(part).toMatchObject({ unavailable: expect.stringContaining("so it is not shown.") });
    expect(JSON.stringify(part)).not.toContain("'x'");
  });

  test("a long definition is cut, and says so", async () => {
    const { send } = scripted(() => ({ columns: ["statement"], rows: [[`CREATE VIEW ${"x".repeat(3_000_000)}`]] }));
    const [part] = (await readSource(send, ["a", "b"], "view")).parts;
    expect(part).toHaveProperty("truncated");
  });

  test("an engine this package does not know is a stream that says its name, and a failed view says that", async () => {
    const { send } = scripted((sql) =>
      sql.includes("v_failed_mat_views")
        ? { columns: ["name"], rows: [["b"]] }
        : {
            columns: ["name", "engine", "mode", "total_rows", "total_bytes", "live"],
            rows: [
              ["a", "Something", "", "7", "9007199254740993", false],
              ["b", "MaterializedView", "", null, null, true],
            ],
          },
    );
    expect(await listObjects(send, IN, "stream")).toEqual([
      { path: ["default", "a"], name: "a", kind: "stream", rowCount: 7, status: "Something" },
    ]);
    expect((await listObjects(send, IN, "materialized_view"))[0]?.status).toBe("failed");
    expect(() => kindOf("table")).toThrow("no kind of the manifest: table");
  });

  test("more than the tree lists is said and not cut", async () => {
    const many = (count: number) => ({
      columns: ["name", "engine", "origin"],
      rows: Array.from({ length: count }, (_, at) => [`n${at}`, "Stream", "SQLUserDefined"]),
    });
    const { send } = scripted((sql) => many(sql.includes("system.databases") ? 1_001 : 10_001));
    await expect(listDatabases(send)).rejects.toMatchObject({ kind: "byte-budget-refusal" });
    await expect(listObjects(send, IN, "stream")).rejects.toThrow("more than 10,000 streams and views");
    const counts = await countObjects(send, IN);
    expect(counts.stream).toEqual({ unavailable: expect.stringContaining("more than 10,000 streams") });
    expect(counts.function).toEqual({ unavailable: expect.stringContaining("more than 10,000 functions") });
    const lost: Send = () => Promise.reject(new TimeplusError("connection", "Gone."));
    await expect(countObjects(lost, IN)).rejects.toThrow("Gone.");
  });
});
