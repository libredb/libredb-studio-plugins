/** Cells: every digit of a number, a map with a key twice, and the names of the columns. */
import { describe, expect, test } from "bun:test";
import { bareType, columnsOf, convertersOf, rowParser } from "../../src/values";
import { captured, VERSIONS } from "../helpers/captures";

const I128 = "-170141183460469231731687303715884105728";
const U256 = "115792089237316195423570985008687907853269984665640564039457584007913129639935";

/** The values of the captured statement of every type, by the names of its columns. */
function valuesOf(version: string, bare: boolean): { readonly row: Record<string, unknown>; readonly texts: string[] } {
  const { text } = captured(version, "values", { bare });
  const { meta } = JSON.parse(text) as { meta: { name: string; type: string }[] };
  const kept = new Set<number>();
  const list = text.slice(text.indexOf("[", text.indexOf('"data"')), text.indexOf(',\n\n\t"rows"'));
  const rows = rowParser((place) => kept.add(place))(list) as unknown[][];
  const convert = convertersOf(meta);
  const row = Object.fromEntries(columnsOf(meta).map(({ name }, at) => [name, convert[at]?.(rows[0]?.[at])]));
  return { row, texts: [...kept].map((place) => meta[place]?.name ?? "") };
}

const SAME = {
  ...{ small: 7, f32: 0.1, yes: true, nothing: null, words: 'q"\\ \n / <a> ü', low: "x", maybe: 5 },
  ...{ day: "2024-01-05", at: "2024-01-05 10:11:12.345", id: "61f0c404-5cb3-11e7-907b-a6006ad3dba0", ip: "10.0.0.1" },
  ...{ pair: [1, "a"], plain_map: { a: 1, b: 2 }, twice_map: '{"a":1,"a":2}', maps: ['{"b":1,"b":3}', { c: 1 }] },
  ...{ i64: "-9223372036854775808", u64: "18446744073709551615", i128: I128, u256: U256, "1": 1, "1 (2)": 1 },
};

describe.each(VERSIONS)("the values of Proton %s", (version) => {
  test("keep every digit where the server may be asked for texts", () => {
    const { row, texts } = valuesOf(version, false);
    expect(row).toMatchObject({
      ...SAME,
      ...{ not_a_number: "nan", below: "-inf", dec: "1.1000", dec256: `1.5${"0".repeat(39)}` },
      many: ["9007199254740993", 1],
    });
    expect(texts).toEqual(["twice_map", "maps"]);
  });

  test("keep every digit of a whole number where it may not", () => {
    const { row } = valuesOf(version, true);
    expect(row).toMatchObject({ ...SAME, not_a_number: null, below: null, dec: 1.1, dec256: 1.5 });
    expect(row.many).toEqual(["9007199254740993", 1]);
  });
});

test("a type is read without what stands around it", () => {
  expect(bareType("low_cardinality(nullable(string))")).toBe("string");
  expect(bareType("nullable(int64)")).toBe("int64");
  expect(bareType("array(nullable(int64))")).toBe("array(nullable(int64))");
  const began = performance.now();
  bareType(`${"nullable(".repeat(200_000)}int64${")".repeat(200_000)}`);
  expect(performance.now() - began).toBeLessThan(1_000);
});

test("only a 64-bit number becomes one, and only where it is exact", () => {
  const convert = (type: string, cell: unknown) => convertersOf([{ name: "a", type }])[0]?.(cell);
  expect(convert("int64", "9007199254740991")).toBe(9007199254740991);
  expect(convert("uint64", "9007199254740992")).toBe("9007199254740992");
  expect(convert("nullable(int64)", null)).toBeNull();
  expect(convert("string", "7")).toBe("7");
  expect(convert("int128", "7")).toBe("7");
  expect(convert("int128", 7)).toBe(7);
  expect(convert("something_new", { a: 1 })).toEqual({ a: 1 });
});

test("a map with a key twice is found behind brackets and quotes inside texts", () => {
  const places: number[] = [];
  const parse = rowParser((place) => places.push(place));
  expect(parse('[["]},[{\\"", {"k":"}","k":"]"}], ["x", {"k":1}]]')).toEqual([
    [']},[{"', '{"k":"}","k":"]"}'],
    ["x", { k: 1 }],
  ]);
  expect(places).toEqual([1]);
});

/** The cells of one row, whose types are `types`, as they are shown. */
const shown = (types: readonly string[], row: string): readonly unknown[] => {
  const [cells = []] = rowParser(() => undefined)(`[${row}]`) as unknown[][];
  return convertersOf(types.map((type, at) => ({ name: String(at), type }))).map((convert, at) => convert(cells[at]));
};

test("a whole number is one up to 2^53, and its digits from there on, wherever it stands", () => {
  expect(
    shown(
      ["int64", "int64", "int256", "array(int64)", "map(string, uint64)", "json", "array(string)"],
      '[9007199254740991, 9007199254740992, -9007199254740993, [9007199254740991, 9007199254740993], {"a":5,"b":18446744073709551615}, {"n":5,"s":"5","b":9007199254740993}, ["5","9007199254740993"]]',
    ),
  ).toEqual([
    ...[9007199254740991, "9007199254740992", "-9007199254740993", [9007199254740991, "9007199254740993"]],
    ...[{ a: 5, b: "18446744073709551615" }, { n: 5, s: "5", b: "9007199254740993" }, ["5", "9007199254740993"]],
  ]);
});

test("a float is a number, also one that the server writes as whole digits", () => {
  expect(
    shown(
      [
        "float64",
        "nullable(float64)",
        "array(array(float64))",
        "map(string, float32)",
        "float64",
        "string",
        "decimal(20, 0)",
      ],
      '[100000000000000000000, -9007199254740992, [[100000000000000000000, 0.5, "nan"]], {"a":9007199254740992}, "-inf", "100000000000000000000", "100000000000000000000"]',
    ),
  ).toEqual([
    1e20,
    -(2 ** 53),
    [[1e20, 0.5, "nan"]],
    { a: 2 ** 53 },
    "-inf",
    "100000000000000000000",
    "100000000000000000000",
  ]);
});
