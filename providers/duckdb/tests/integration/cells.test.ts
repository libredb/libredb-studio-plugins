/**
 * The cells read from the driver's vectors (src/cells.ts) are what the driver and its JSON converter answer for them, as
 * a value and as a text, over values of every type of DuckDB in every container it has. The real driver is what is
 * asked, so its private members the module reads are held to their names and their meaning here.
 */
import * as driver from "@duckdb/node-api";
import { ROW_MAX_PARTS, textInPieces } from "@libredb/provider-sdk/calls";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cellsOf, type Size } from "../../src/cells";

let instance: driver.DuckDBInstance;
let connection: driver.DuckDBConnection;

beforeAll(async () => {
  instance = await driver.DuckDBInstance.create(":memory:");
  connection = await instance.connect();
});

afterAll(() => {
  connection.closeSync();
  instance.closeSync();
});

/** The chunks of `sql`, each with vectors of its own at every call. */
async function chunksOf(sql: string): Promise<(() => driver.DuckDBDataChunk)[]> {
  const chunks = await (await connection.run(sql)).fetchAllChunks();
  return chunks.map((chunk) => () => new driver.DuckDBDataChunk(chunk.chunk));
}

const columnsOf = (chunk: driver.DuckDBDataChunk) =>
  Array.from({ length: chunk.columnCount }, (_, at) => chunk.getColumnVector(at));

const none = (): Size => ({ items: 0, bytes: 0 });

/** How many items a value has: the members of its lists and the keys of its documents, an empty list one. */
function itemsOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const members = Object.values(value);
  return members.reduce<number>((items, member) => items + itemsOf(member), Math.max(1, members.length));
}

/**
 * Reads every cell of `sql` both ways and holds it to the driver's own answer. It answers the values. `hasItems` is
 * false where the items are counted another way than `itemsOf` does.
 */
async function check(sql: string, hasItems = true): Promise<unknown[]> {
  const toJson = driver.JsonDuckDBValueConverter;
  const values: unknown[] = [];
  for (const vectorsOf of await chunksOf(sql)) {
    const [own, asValues, asTexts] = [columnsOf(vectorsOf()), columnsOf(vectorsOf()), columnsOf(vectorsOf())];
    const { rowCount } = vectorsOf();
    for (const [column, vector] of own.entries()) {
      const [valued, written] = [cellsOf(asValues[column]!, driver), cellsOf(asTexts[column]!, driver)];
      for (let at = 0; at < rowCount; at += 1) {
        const expected = toJson(vector.getItem(at), vector.type, toJson);
        const value = valued.value(at, none());
        const text = textInPieces();
        written.write(at, text);
        // Compared with the types first, for a failure says more, then with the order of the keys.
        expect(value).toEqual(expected);
        expect(JSON.stringify(value)).toBe(JSON.stringify(expected));
        expect(text.toString()).toBe(JSON.stringify(expected));
        const size = none();
        valued.measure(at, size);
        if (hasItems) expect([sql, size.items]).toEqual([sql, itemsOf(expected)]);
        values.push(value);
      }
    }
  }
  return values;
}

/** The first cell of each column of `sql`, as a value and as its text. */
async function cellsIn(sql: string): Promise<{ readonly value: unknown; readonly text: string }[]> {
  const [vectorsOf] = await chunksOf(sql);
  const [asValues, asTexts] = [columnsOf(vectorsOf!()), columnsOf(vectorsOf!())];
  return asValues.map((vector, column) => {
    const text = textInPieces();
    cellsOf(asTexts[column]!, driver).write(0, text);
    return { value: cellsOf(vector, driver).value(0, none()), text: text.toString() };
  });
}

/** Each type of DuckDB's own list of them, by the name of its column there. */
async function typeNames(): Promise<string[]> {
  const result = await connection.run("SELECT * FROM test_all_types()");
  return result.columnNames();
}

const CONTAINERS: [what: string, of: (value: string) => string][] = [
  ["itself", (value) => value],
  ["a list", (value) => `[${value}, NULL, ${value}]`],
  ["a list in a list", (value) => `[[${value}], [], NULL, [${value}, ${value}]]`],
  ["an array", (value) => `array_value(${value}, NULL, ${value})`],
  ["an array in an array", (value) => `array_value(array_value(${value}, NULL), array_value(NULL, ${value}))`],
  ["a struct", (value) => `{'b': ${value}, 'a': 1, '34': ${value}, '7': [${value}]}`],
  ["a tuple", (value) => `row(${value}, 'x', [${value}])`],
  ["a map", (value) => `MAP {'k': ${value}, 'l': NULL}`],
  ["the keys of a map", (value) => `CASE WHEN ${value} IS NULL THEN NULL ELSE MAP {${value}: 1} END`],
  ["a union", (value) => `union_value(tagged := ${value})`],
  ["a list of structs", (value) => `[{'a': ${value}}, NULL, {'a': NULL}]`],
];

describe("a cell is what the driver's converter answers for it, as a value and as its text", () => {
  test.each(CONTAINERS)("in %s, for every type of DuckDB", async (_what, of) => {
    const names = await typeNames();
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) {
      const column = `"${name}"`;
      // An INTERVAL is a document in JSON alone, and of a VARIANT the nodes are counted.
      const hasItems = !["interval", "variant"].includes(name);
      await check(`SELECT ${of(column)} AS v FROM test_all_types()`, hasItems);
    }
  });

  test("of a union with several members, one of them a list", async () => {
    const values = await check(
      `SELECT CASE i % 4 WHEN 0 THEN u.n::UNION(n INTEGER, l VARCHAR[]) WHEN 1 THEN ['a', 'b']::VARCHAR[]::UNION(n INTEGER, l VARCHAR[])
         WHEN 2 THEN NULL ELSE NULL::VARCHAR[]::UNION(n INTEGER, l VARCHAR[]) END AS v
       FROM (SELECT i, {'n': i::INTEGER} AS u FROM range(8) r(i))`,
    );
    expect(values.slice(0, 3)).toEqual([{ tag: "n", value: 0 }, { tag: "l", value: ["a", "b"] }, null]);
  });

  test("of texts with quotes, control characters and letters outside Latin-1", async () => {
    const [value] = await check(
      `SELECT [chr(34) || '\\' || chr(10) || chr(1) || chr(8232), 'ğüş', chr(128512), '', chr(65279) || 'x'] AS v`,
    );
    expect(value).toEqual(['"\\\n\u0001\u2028', "ğüş", "\u{1f600}", "", "\ufeffx"]);
  });

  test("of a struct with keys that need quoting and that are numbers, which stand first", async () => {
    const [value] = await check(`SELECT {'a"b': 1, '900': 2, 'ö': 3, '34': [4], '9 lives': 5} AS v`);
    expect(Object.keys(value as object)).toEqual(["34", "900", 'a"b', "ö", "9 lives"]);
  });

  test("of a struct with a key that set in an object is none, which the driver's converter leaves out", async () => {
    const documents = `{'a': 'x', '__proto__': ['y']}`;
    const [struct, variant] = await cellsIn(`SELECT ${documents} AS s, (${documents}::JSON)::VARIANT AS v`);
    for (const { value, text } of [struct!, variant!]) {
      expect(Object.entries(value as object)).toEqual([
        ["a", "x"],
        ["__proto__", ["y"]],
      ]);
      expect(text).toBe('{"a":"x","__proto__":["y"]}');
    }
  });

  test("of rows of several vectors, with lists that are NULL among them", async () => {
    const values = await check(
      `SELECT CASE WHEN i % 7 = 0 THEN NULL ELSE [x::VARCHAR FOR x IN range(i % 5)] END AS l,
         CASE WHEN i % 3 = 0 THEN NULL ELSE {'a': i, 'b': CASE WHEN i % 2 = 0 THEN NULL ELSE [i, i + 1] END} END AS s
       FROM range(5000) r(i)`,
    );
    expect(values).toHaveLength(10_000);
  });
});

describe("a VARIANT is what the driver's converter answers for it", () => {
  /** Of a scalar the converter goes by the type it had, and of the members of a list only where these are several. */
  const NUMBERS = [
    "4294967295::UINTEGER",
    "3e10::FLOAT",
    "3e10::DOUBLE",
    "1.5::DOUBLE",
    "'inf'::DOUBLE",
    "'nan'::FLOAT",
  ];

  test.each(CONTAINERS)("in %s, for every type that it holds", async (what, of) => {
    for (const name of await typeNames()) {
      // DuckDB 2.0.1 writes such a VARIANT with a child that is no node of it, and the driver fails on it by chance.
      if (name === "union" && what === "a list in a list") continue;
      const sql = `SELECT ${of(`"${name}"`)}::VARIANT AS v, [${of(`"${name}"`)}::VARIANT] AS l FROM test_all_types()`;
      // Not every type can be a VARIANT.
      const isOne = await connection.run(sql).then(
        () => true,
        () => false,
      );
      if (isOne) await check(sql, false);
    }
  });

  test("of numbers that it writes as a text or not by the members beside them", async () => {
    for (const number of NUMBERS) {
      await check(
        `SELECT ${number}::VARIANT AS a, [${number}, ${number}]::VARIANT AS b, [${number}::VARIANT, 'x'::VARIANT]::VARIANT AS c,
           [NULL, ${number}::VARIANT, NULL]::VARIANT AS d, {'n': ${number}, '5': [${number}::VARIANT, [1]::VARIANT]}::VARIANT AS e`,
        false,
      );
    }
  });

  test("of documents of JSON", async () => {
    const values = await check(
      `SELECT ('{"b": [1, 2.5, "x", null, {"900": [], "a": {}}], "10": -1, "9": "' || i || '", "ü": [[], [[]]]}')::JSON::VARIANT AS v
       FROM range(3000) r(i)`,
      false,
    );
    expect(values).toHaveLength(3_000);
    expect(Object.keys(values[0] as object)).toEqual(["9", "10", "b", "ü"]);
  });

  test("counts its nodes, and a scalar as no item", async () => {
    const [chunk] = await chunksOf("SELECT [1, 2, 3]::VARIANT AS a, 5::VARIANT AS b, NULL::VARIANT AS c");
    const items = columnsOf(chunk!()).map((vector) => {
      const size = none();
      cellsOf(vector, driver).measure(0, size);
      return size.items;
    });
    expect(items).toEqual([4, 0, 0]);
  });
});

describe("a vector", () => {
  test.each([
    ["texts", "repeat('x', 100) || i"],
    ["lists of texts", "[repeat('x', 100) || i]"],
    ["blobs", "(repeat('x', 100) || i)::BLOB"],
    ["bit strings", "repeat('01', 50)::BIT"],
    ["large numbers", "repeat('9', 100)::BIGNUM"],
    ["VARIANTs", "{'a': repeat('x', 100)}::VARIANT"],
  ])("of %s keeps no value that was read from it", async (_what, value) => {
    const [chunk] = await chunksOf(`SELECT ${value} AS v FROM range(100) r(i)`);
    const [vector] = columnsOf(chunk!());
    const cells = cellsOf(vector!, driver);
    for (let at = 0; at < 100; at += 1) {
      cells.value(at, none());
      cells.write(at, textInPieces());
    }

    /** Everything that a vector and the ones inside it keep. */
    const kept = (held: object): unknown[] =>
      Object.entries(held).flatMap(([name, member]) => {
        if (name === "itemCache") return (member as unknown[]).filter((item) => item !== undefined);
        const inner: unknown[] = Array.isArray(member) ? member : [member];
        return inner.flatMap((each) => (each instanceof driver.DuckDBVector ? kept(each) : []));
      });
    expect(kept(vector!)).toEqual([]);
    // The driver does keep them, in the place that is looked into here.
    if (value.startsWith("repeat('x'") || value.startsWith("[")) {
      vector!.getItem(0);
      expect(kept(vector!)).not.toEqual([]);
    }
  });

  test.each([
    ["lists", "[1, 2, 3, 4, 5, 6]"],
    ["VARIANT lists", "[1, 2, 3, 4, 5, 6]::VARIANT"],
    ["VARIANT documents", "{'a': 1, 'b': 2, 'c': 3, 'd': 4, 'e': 5, 'f': 6}::VARIANT"],
  ])("of %s is written no further once the text is too long", async (_what, value) => {
    const [chunk] = await chunksOf(`SELECT ${value} AS v`);
    let pieces = 0;
    cellsOf(columnsOf(chunk!())[0]!, driver).write(0, { add: () => (pieces += 1), isTooLong: true });
    expect(pieces).toBeLessThanOrEqual(2);
  });

  test("of VARIANTs whose children are not its own fails as the driver does", async () => {
    const [chunk] = await chunksOf("SELECT [1, 2]::VARIANT AS v");
    const vector = columnsOf(chunk!())[0] as driver.DuckDBVariantVector;
    vector["childrenList"].getEntryLength = () => 1;
    const failure = "Malformed VARIANT: children slice [0, 2) out of bounds (row children length 1)";
    expect(() => vector.getItem(0)).toThrow(failure);
    expect(() => cellsOf(vector, driver).value(0, none())).toThrow(failure);
  });

  test("of too many items is counted no further than that", async () => {
    const [chunk] = await chunksOf(`SELECT [[] FOR x IN range(${3 * ROW_MAX_PARTS})] AS v`);
    const size = none();
    cellsOf(columnsOf(chunk!())[0]!, driver).measure(0, size);
    expect(size.items).toBe(3 * ROW_MAX_PARTS);
  });
});
