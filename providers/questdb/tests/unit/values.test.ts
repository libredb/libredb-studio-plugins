/** How a cell and a column's type arrive, over the answers each version was captured with. */
import { expect, test } from "bun:test";
import { headColumns, memberOf } from "../../src/answer";
import { binaryNotice, columnsOf, convertersOf } from "../../src/values";
import { captured, VERSIONS } from "../helpers/captures";

test.each(VERSIONS)("every type of QuestDB %s arrives as the server holds it", (version) => {
  const body: unknown = JSON.parse(captured(version, "select * from types").text);
  const columns = headColumns(body) ?? [];
  const convert = convertersOf(columns);
  const rows = (memberOf(body, "dataset") as unknown[][]).map((row) =>
    Object.fromEntries(columns.map(({ name }, at) => [name, convert[at]?.(row[at])])),
  );
  expect(rows[0]).toEqual({
    ...{ b: true, by: 127, sh: 32_767, ch: "x", i: 2_147_483_647, l: "9007199254740993" },
    l256: "0x7ee65ec7b6e3bc3a422a8855e9d7bfd29199af5c2aa91ba39c022fa261bdede7",
    ...{ f: 1.1, d: 0.1, s: "text", v: 'vär "q" \\ ', sy: "sym", dt: "2026-12-20T00:00:00.123Z" },
    ...{ ts: "2026-12-20T00:00:00.123456Z", tn: "2026-12-20T00:00:00.123456789Z" },
    ...{ u: "11111111-2222-3333-4444-555555555555", ip: "192.168.1.1", bin: null, g5: "u33dr", g3: "1010101" },
    ...{ dec1: "1234567890123456789012345678.0123456789", dec2: "1.10", arr: [1, 2.5, null] },
    arr2: [
      [1, 2],
      [3, 4],
    ],
  });
  expect(rows[1]).toMatchObject({ b: false, by: 0, sh: 0, i: null, l: null, d: null, s: null, arr: null });
  expect(rows[2]).toMatchObject({ l: "-9223372036854775807", d: 1.7976931348623157e308, s: "", v: "" });
  expect(rows[3]).toMatchObject({ l: 9_007_199_254_740_991, d: 5e-324 });
  const types = Object.fromEntries(columnsOf(columns).map(({ name, type }) => [name, type]));
  expect(types).toMatchObject({
    l: "LONG",
    arr: "DOUBLE[]",
    arr2: "DOUBLE[][]",
    dec1: "DECIMAL(38,10)",
    bin: "BINARY",
  });
});

test("a value of a type or a form the package does not expect is as sent", () => {
  const [long, other] = convertersOf([
    { name: "a", type: "LONG" },
    { name: "b", type: "toString" },
  ]);
  expect([long?.("x"), long?.(5), long?.(true)]).toEqual(["x", 5, true]);
  expect(other?.({ a: 1 })).toEqual({ a: 1 });
  const array = { name: "a", type: "ARRAY" };
  expect(columnsOf([array, { ...array, elemType: "DOUBLE", dim: 1e9 }]).map(({ type }) => type)).toEqual([
    "ARRAY",
    `DOUBLE${"[]".repeat(32)}`,
  ]);
});

test("binary columns are named, at most five of them, and nothing else is", () => {
  const binary = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `b${at}`, type: "BINARY" }));
  expect(binaryNotice([{ name: "a", type: "INT" }])).toBeUndefined();
  expect(binaryNotice(binary(1))).toBe(
    'b0 is binary, which QuestDB does not send over HTTP, so it shows as null. Read a value with base64("b0", 1000).',
  );
  expect(binaryNotice(binary(7))).toStartWith("b0, b1, b2, b3, b4 and 2 more are binary");
  expect(binaryNotice([{ name: "a\u202eb", type: "BINARY" }])).toContain("a\\u202eb");
  expect(binaryNotice([{ name: "a b", type: "BINARY" }])).toEndWith('base64("a b", 1000).');
});

test("a notice is bounded however long the names are, and shows no name that a statement cannot hold", () => {
  const named = (...names: readonly string[]) => names.map((name) => ({ name, type: "BINARY" }));
  const long = "x".repeat(1_048_576);
  expect(binaryNotice(named(long))).toBe(
    "One column is binary, which QuestDB does not send over HTTP, so it shows as null. Read a value with base64(column, 1000).",
  );
  expect(binaryNotice(named(long, "a"))).toStartWith("2 columns are binary");
  expect(binaryNotice(named("a", long, "b"))).toStartWith("a and 2 more are binary");
  const five = named(...Array.from({ length: 5 }, (_, at) => `${at}`.repeat(127)));
  expect(binaryNotice(five)?.length).toBeLessThan(600);
  for (const name of ['a"b', "a\u202eb", ""]) {
    expect(binaryNotice(named(name))).toEndWith("base64(column, 1000).");
  }
});
