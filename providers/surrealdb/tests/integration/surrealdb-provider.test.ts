/** The record as the host uses it, over a server that replays what each version answered. */
import { afterEach, describe, expect, test } from "bun:test";
import record from "../../src/index";
import { browsed } from "../helpers/browsed";
import { answerCaptures, type Captured, replay, stepsOf, treeCaptures, VERSIONS } from "../helpers/captures";
import { startServer, stopServers } from "../helpers/fake-server";
import { answered, callContext, openContext, PASSWORD, refusalOf, run, serve } from "../helpers/served";

afterEach(stopServers);

/** What the editor shows of a captured answer: the rows, or the refusal. */
async function shown(version: string, captured: Captured): Promise<unknown> {
  const { session } = await serve(() => stepsOf(captured), { version });
  try {
    const { results, warnings } = await answered(await run(session, captured.text, { page: { unlimited: true } }));
    return {
      rows: results.map(({ rows }) => rows),
      types: results.map(({ columns }) => columns.map(({ type }) => type)),
      warnings,
    };
  } catch (error) {
    return refusalOf(error);
  }
}

/** Each value of a text and the cell it is, with the type of its column; both versions answer the same. */
const CELLS: Readonly<Record<string, readonly [unknown, string | undefined]>> = {
  "9007199254740993": [BigInt("9007199254740993"), "int"],
  "-9223372036854775808": [BigInt("-9223372036854775808"), "int"],
  "1.0f": [1, "float"],
  "1e400": [Number.POSITIVE_INFINITY, "float"],
  "-0.0": [0, "float"],
  NaN: [Number.NaN, "float"],
  "1.10dec": ["1.1", "decimal"],
  NULL: [null, undefined],
  "''": ["", "string"],
  true: [true, "bool"],
  "d'2024-01-01T00:00:00.123456789Z'": ["2024-01-01T00:00:00.123456789Z", "datetime"],
  "d'1969-12-31T23:59:59.5Z'": ["1969-12-31T23:59:59.5Z", "datetime"],
  "d'-0001-01-01T00:00:00Z'": ["-0001-01-01T00:00:00Z", "datetime"],
  "d'+20000-01-01T00:00:00Z'": ["+20000-01-01T00:00:00Z", "datetime"],
  "1w2d3h4m5s6ms7us8ns": ["1w2d3h4m5s6ms7\u00b5s8ns", "duration"],
  "0ns": ["0ns", "duration"],
  "u'0195c1a0-0000-7000-8000-000000000001'": ["0195c1a0-0000-7000-8000-000000000001", "uuid"],
  "b'00ff10'": [Uint8Array.of(0, 255, 16), "bytes"],
  "person:abc": ["person:abc", "record"],
  "person:\u27e8a b\u27e9": ["person:`a b`", "record"],
  "person:`8`": ["person:`8`", "record"],
  "person:9007199254740993": ["person:9007199254740993", "record"],
  "person:['x', 1, d'2024-01-01T00:00:00Z']": ["person:['x', 1, d'2024-01-01T00:00:00Z']", "record"],
  "person:1..5": ["person:1..5", "record"],
  "\u27e8ta ble\u27e9:1": ["`ta ble`:1", "record"],
  "(1.5, 2.5)": [{ type: "Point", coordinates: [1.5, 2.5] }, "geometry"],
  "1>..5": ["1>..5", "range"],
  "'a'..'b'": ["'a'..'b'", "range"],
  "<regex>'a.*b'": ["/a.*b/", "regex"],
  "'x\\u0000y'": ["x\u0000y", "string"],
};
const CELLS_OF_4: typeof CELLS = {
  "1u8": [1, "int"],
  "18446744073709551615u64": ["18446744073709551615", "decimal"],
  "1.5f32": [1.5, "float"],
  'f"b:/one"': ['f"b:/one"', "file"],
  "<date>'2024-02-03'": ["2024-02-03T00:00:00Z", "datetime"],
};

describe.each(VERSIONS)("SurrealDB %s", (version) => {
  const answers = answerCaptures(version);
  const find = (text: string): Captured => {
    const found = answers.find((each) => each.text === text);
    if (found === undefined) throw new Error(`no capture of ${text}`);
    return found;
  };
  const cells = Object.entries({ ...CELLS, ...(version.startsWith("4") ? CELLS_OF_4 : {}) });

  test.each(cells)("the value %s", async (text, [cell, type]) => {
    expect(await shown(version, find(`RETURN ${text}`))).toEqual({
      rows: [[{ value: cell }]],
      types: [[type]],
      warnings: [],
    });
  });

  test("records are rows, with the record's id in front", async () => {
    const { rows } = (await shown(version, find("SELECT * FROM person"))) as { rows: Record<string, unknown>[][] };
    expect(rows).toEqual([
      [
        { id: "person:1", addr: { city: "c" }, age: 1, name: "a", tags: ["x"], up: "A" },
        { id: "person:2", addr: { city: "d" }, age: 30, name: "b", tags: [], up: "B", best: "person:1" },
      ],
    ]);
    expect(await shown(version, find("SELECT * FROM nothing"))).toEqual({ rows: [[]], types: [[]], warnings: [] });
  });

  test("a text of three statements answers the two that answer something", async () => {
    expect(await shown(version, find("LET $x = 1; SELECT * FROM loose; RETURN $x"))).toMatchObject({
      rows: [
        [
          { id: "loose:1", x: 1, y: "a" },
          { id: "loose:2", x: 1.5, y: null, z: { q: 1 } },
        ],
        [{ value: 1 }],
      ],
    });
  });

  test("an error says which statement it was, or where the text is wrong", async () => {
    expect(await shown(version, find("RETURN 1; THROW 'stopped'; RETURN 3"))).toEqual({
      kind: "query",
      message: "Statement 2 of 3: An error occurred: stopped. The other statements ran.",
    });
    expect(await shown(version, find("RETURN 1;\nRETURN '\u00fc' x"))).toMatchObject({ kind: "query", position: 22 });
    expect(await shown(version, find("CREATE person:1 CONTENT { name: 'a', tags: [], addr: { city: 'c' } }"))).toEqual({
      kind: "query",
      message: "Database record `person:1` already exists.",
    });
    expect(await shown(version, find("SELECT sleep(1s) FROM person TIMEOUT 1ms"))).toMatchObject({ kind: "timeout" });
  });

  test("every captured answer is rows or an error a user is told", async () => {
    for (const captured of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const answer = await shown(version, captured);
      expect(answer).not.toMatchObject({ kind: "connection" });
      expect(answer).not.toEqual({ kind: undefined });
    }
  });

  test("the whole record: open, test, browse, run and close", async () => {
    const { impl } = record;
    const server = await startServer({ version: `surrealdb-${version}`, query: replay(treeCaptures(version), "root") });
    const connection = {
      host: "127.0.0.1",
      port: server.port,
      user: "studio",
      password: PASSWORD,
      database: "shop",
      schema: "live",
    };
    const opened = await impl.open(openContext(connection, { readOnly: true }));
    expect(opened).toMatchObject({ serverVersion: version, engineUser: "studio" });
    const { handle } = opened;
    expect(await impl.health(handle, callContext())).toMatchObject({ description: `SurrealDB ${version}` });
    expect(await impl.objects!.tree!(handle, { action: "containers" }, callContext())).toMatchObject({
      containers: expect.any(Array),
    });
    await impl.close(handle, callContext());
  });
});

test("no answer of the tree holds the password it was asked with", async () => {
  const { tree, server } = await browsed("4.1.5", "root viewer");
  const answer = await tree({ action: "describeMany", container: ["shop", "live"], kind: "table" });
  expect(JSON.stringify(answer)).not.toContain("viewer");
  expect(server.received.length).toBeGreaterThan(0);
});
