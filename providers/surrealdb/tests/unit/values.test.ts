/** Each typed value as a cell, at its zero as well, and what is a failure and no cell. */
import { describe, expect, test } from "bun:test";
import { cellOf, membersOf, typeOf } from "../../src/values";
import type { WireValue } from "../../src/wire-value";
import { int, list, NONE, record, text } from "../helpers/fake-server";

const NULL = { value: "null" };

test.each<[WireValue, unknown]>([
  [NONE, null],
  [NULL, null],
  [{ value: "bool", bool: true }, true],
  [{ value: "bool" }, false],
  [text("x\0y"), "x\0y"],
  [{ value: "string" }, ""],
  [int(7), 7],
  [{ value: "int64" }, 0],
  [{ value: "int64", int64: "9007199254740991" }, 9_007_199_254_740_991],
  [{ value: "int64", int64: "9007199254740993" }, BigInt("9007199254740993")],
  [{ value: "int64", int64: "-9223372036854775808" }, BigInt("-9223372036854775808")],
  [{ value: "u64", u64: "18446744073709551615" }, BigInt("18446744073709551615")],
  [{ value: "i8", i8: -1 }, -1],
  [{ value: "u32", u32: 4_294_967_295 }, 4_294_967_295],
  [{ value: "f16" }, 0],
  [{ value: "f32", f32: 1.5 }, 1.5],
  [{ value: "float64", float64: Number.NaN }, Number.NaN],
  [{ value: "float64", float64: -Infinity }, -Infinity],
  [{ value: "decimal", decimal: { value: "100000000000000000000" } }, "100000000000000000000"],
  [{ value: "bigdecimal", bigdecimal: { value: "1.50" } }, "1.50"],
  [{ value: "datetime", datetime: { seconds: "1704067200", nanos: 123_456_789 } }, "2024-01-01T00:00:00.123456789Z"],
  [{ value: "timestamp", timestamp: { seconds: "1706955072", nanos: 120_000_000 } }, "2024-02-03T10:11:12.12"],
  [{ value: "date", date: { days: 19_756 } }, "2024-02-03"],
  [{ value: "time", time: { nanos: "36672123456000" } }, "10:11:12.123456"],
  [{ value: "interval", interval: { months: 1, days: 2 } }, "P1M2D"],
  [{ value: "duration", duration: { seconds: "788645", nanos: 6_007_008 } }, "1w2d3h4m5s6ms7\u00b5s8ns"],
  [
    { value: "uuid", uuid: { bytes: Buffer.from("0195c1a0000070008000000000000001", "hex") } },
    "0195c1a0-0000-7000-8000-000000000001",
  ],
  [{ value: "bytes", bytes: Buffer.from([0, 255]) }, Uint8Array.from([0, 255])],
  [{ value: "bytes" }, new Uint8Array()],
  [{ value: "record_id", record_id: { table: "person", id: { id: "int64", int64: "1" } } }, "person:1"],
  [{ value: "string_record_id", string_record_id: "person:1" }, "person:1"],
  [{ value: "table", table: "person" }, "person"],
  [{ value: "regex", regex: "a.*b" }, "/a.*b/"],
  [{ value: "file", file: { bucket: "b", key: "/one" } }, 'f"b:/one"'],
  [list(int(1), NONE, NULL, list()), [1, null, null, []]],
  [{ value: "set", set: { values: [int(1), int(2)] } }, [1, 2]],
])("%j", (value, cell) => {
  expect(cellOf(value)).toEqual(cell);
});

describe("an object", () => {
  test("leaves out a member that is NONE and keeps one that is null", () => {
    expect(cellOf(record({ a: NONE, b: NULL, c: text("") }))).toEqual({ b: null, c: "" });
  });

  test("has every member as its own, whatever its name", () => {
    const cell = cellOf(record({ __proto__: int(1), constructor: int(2), "": int(3) })) as object;
    const named = cellOf({
      value: "object",
      object: { items: [{ key: "__proto__", value: int(1) }, { value: int(3) }] },
    }) as object;
    expect(Object.entries(named)).toEqual([
      ["__proto__", 1],
      ["", 3],
    ]);
    expect(Object.getPrototypeOf(named)).toBe(Object.prototype);
    expect(Object.hasOwn(cell, "constructor")).toBe(true);
  });

  test("a member without a value is an answer that broke off", () => {
    expect(() => membersOf({ items: [{ key: "a" }] })).toThrow("The answer broke off before its end.");
  });
});

test("a geometry is GeoJSON, its zeros included", () => {
  const point = { x: 1.5, y: 2.5 };
  const ring = { points: [{}, { x: 1 }, { x: 1, y: 1 }, {}] };
  const cell = (geometry: object) => cellOf({ value: "geometry", geometry });
  expect(cell({ geometry: "point", point })).toEqual({ type: "Point", coordinates: [1.5, 2.5] });
  expect(cell({ geometry: "point" })).toEqual({ type: "Point", coordinates: [0, 0] });
  expect(cell({ geometry: "line", line: { points: [point, {}] } })).toEqual({
    type: "LineString",
    coordinates: [
      [1.5, 2.5],
      [0, 0],
    ],
  });
  const square = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ];
  expect(cell({ geometry: "polygon", polygon: { exterior: ring, interiors: [ring] } })).toEqual({
    type: "Polygon",
    coordinates: [square, square],
  });
  expect(cell({ geometry: "multi_point", multi_point: ring })).toEqual({ type: "MultiPoint", coordinates: square });
  expect(cell({ geometry: "multi_line", multi_line: { lines: [ring] } })).toEqual({
    type: "MultiLineString",
    coordinates: [square],
  });
  expect(cell({ geometry: "multi_polygon", multi_polygon: { polygons: [{ exterior: ring }] } })).toEqual({
    type: "MultiPolygon",
    coordinates: [[square]],
  });
  expect(cell({ geometry: "collection", collection: { geometries: [{ geometry: "point", point }] } })).toEqual({
    type: "GeometryCollection",
    geometries: [{ type: "Point", coordinates: [1.5, 2.5] }],
  });
});

test("a kind the package does not know is a failure that names it, and never an empty cell", () => {
  expect(() => cellOf({ value: "tensor" })).toThrow("a value of the kind tensor this package does not know");
  expect(() => cellOf({})).toThrow("a value of a kind this package does not know");
  expect(() => cellOf({ value: "geometry", geometry: { geometry: "solid" } })).toThrow("the kind solid");
});

test("a value may nest a hundred levels and no more", () => {
  const nested = (depth: number, wrap: (value: WireValue) => WireValue): WireValue => {
    let value: WireValue = int(1);
    for (let each = 0; each < depth; each += 1) value = wrap(value);
    return value;
  };
  for (const wrap of [(value: WireValue) => list(value), (value: WireValue) => record({ a: value })]) {
    expect(() => cellOf(nested(100, wrap))).not.toThrow();
    expect(() => cellOf(nested(101, wrap))).toThrow("nested deeper than 100 levels");
  }
});

test("a column's type is the kind of its value, in the server's words", () => {
  const types = [int(1), { value: "float64" }, { value: "record_id" }, { value: "datetime" }, record({}), NONE, NULL];
  expect(types.map(typeOf)).toEqual(["int", "float", "record", "datetime", "object", undefined, undefined]);
});

test("very many objects whose member's name is a number take little more memory than others", async () => {
  // Made member by member, they do not fit the child, and would take their memory from this process.
  const { outputs } = await Bun.build({
    entrypoints: [`${import.meta.dir}/../helpers/number-key-maps.ts`],
    target: "node",
  });
  const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-"], {
    stdin: outputs[0]!,
    stderr: "ignore",
    timeout: 20_000,
  });
  expect(await new Response(child.stdout).text()).toBe('{"objects":20000,"last":{"1000":true}}');
});
