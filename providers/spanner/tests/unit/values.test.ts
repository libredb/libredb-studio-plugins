/** What each type's value becomes, with every digit, and the words a type is shown with. */
import { expect, test } from "bun:test";
import type { SpannerType, WireValue } from "../../src/part-decoder";
import { joined, RowAssembler } from "../../src/rows";
import { typeWords, valueOf } from "../../src/values";
import { inChild } from "../helpers/child";

const T = (code: string, more: Partial<SpannerType> = {}): SpannerType => ({ code, ...more });

test.each<[string, SpannerType, WireValue, unknown]>([
  ["an INT64", T("INT64"), "9007199254740991", 9_007_199_254_740_991],
  ["the first INT64 a number would round", T("INT64"), "9007199254740993", BigInt("9007199254740993")],
  ["an INT64 past the safe ones", T("INT64"), "9223372036854775807", BigInt("9223372036854775807")],
  ["the least INT64", T("INT64"), "-9223372036854775808", BigInt("-9223372036854775808")],
  ["BYTES of another form", T("BYTES"), "QQ==QQ==", "QQ==QQ=="],
  ["an OID", T("INT64", { annotation: "PG_OID" }), "16384", 16_384],
  ["a FLOAT64", T("FLOAT64"), 0.1, 0.1],
  ["a FLOAT64 that is no number", T("FLOAT64"), "NaN", "NaN"],
  ["a FLOAT32", T("FLOAT32"), 0.10000000149011612, 0.10000000149011612],
  ["a BOOL", T("BOOL"), true, true],
  ["BYTES", T("BYTES"), "AP8=", new Uint8Array([0, 255])],
  ["BYTES that are no base64", T("BYTES"), "a-b", "a-b"],
  ["a NUMERIC", T("NUMERIC"), "99999999999999999999999999999.999999999", "99999999999999999999999999999.999999999"],
  ["a TIMESTAMP", T("TIMESTAMP"), "2026-01-01T00:00:00.123456789Z", "2026-01-01T00:00:00.123456789Z"],
  ["a JSON", T("JSON"), '{"a":9007199254740993}', '{"a":9007199254740993}'],
  ["a null", T("INT64"), null, null],
  ["an INT64 of another form", T("INT64"), "1e3", "1e3"],
  ["an INT64 that is a number", T("INT64"), 7, 7],
  ["a type nobody knows", T("TYPE_99"), ["a", { b: 1 }], ["a", { b: 1 }]],
  ["an ARRAY", T("ARRAY", { element: T("INT64") }), ["1", null], [1, null]],
])("%s", (_name, type, sent, shown) => {
  expect(valueOf(type, sent)).toEqual(shown as never);
});

test("a STRUCT is an object by name, or pairs where a name is missing or stands twice", () => {
  const struct = (...names: string[]) => T("STRUCT", { fields: names.map((name) => ({ name, type: T("INT64") })) });
  expect(valueOf(struct("a", "b"), ["1", "2"])).toEqual({ a: 1, b: 2 });
  expect(valueOf(struct("a", ""), ["1", "2"])).toEqual([
    ["a", 1],
    ["", 2],
  ]);
  expect(valueOf(struct("a", "a"), ["1", "2"])).toEqual([
    ["a", 1],
    ["a", 2],
  ]);
  expect(valueOf(struct("a"), ["1", "2"])).toEqual(["1", "2"]);
  expect(Object.keys(valueOf(struct("__proto__"), ["1"]) as object)).toEqual(["__proto__"]);
});

test("a type is written as its dialect writes it", () => {
  const nested = T("ARRAY", {
    element: T("STRUCT", {
      fields: [
        { name: "a", type: T("INT64") },
        { name: "", type: T("STRING") },
      ],
    }),
  });
  expect(typeWords(nested, "g")).toBe("ARRAY<STRUCT<a INT64, STRING>>");
  expect(typeWords(T("PROTO", { protoName: "shop.Order" }), "g")).toBe("PROTO<shop.Order>");
  expect(typeWords(T("ARRAY", { element: T("STRING") }), "p")).toBe("character varying[]");
  const words = ["INT64", "FLOAT64", "FLOAT32", "BYTES", "TIMESTAMP", "BOOL"].map((code) => typeWords(T(code), "p"));
  expect(words).toEqual(["bigint", "double precision", "real", "bytea", "timestamp with time zone", "boolean"]);
  expect(typeWords(T("NUMERIC", { annotation: "PG_NUMERIC" }), "p")).toBe("numeric");
  expect(typeWords(T("JSON", { annotation: "PG_JSONB" }), "p")).toBe("jsonb");
  expect(typeWords(T("INT64", { annotation: "PG_OID" }), "p")).toBe("oid");
  expect(typeWords(T("TYPE_99"), "p")).toBe("TYPE_99");
});

test("the words of a very wide type are cut", () => {
  const fields = Array.from({ length: 10_000 }, (_, at) => ({ name: `field_${at}`, type: T("INT64") }));
  expect(typeWords(T("STRUCT", { fields }), "g").length).toBeLessThan(2_100);
  expect(typeWords(T("PROTO", { protoName: "x".repeat(100_000) }), "g").length).toBeLessThan(2_100);
});

test("a value that is cut goes on as the protocol states", () => {
  expect(joined("ab", "cd")).toBe("abcd");
  expect(joined(["a", "b"], ["c", "d"])).toEqual(["a", "bc", "d"]);
  expect(joined(["a", ["b"]], [["c"], "d"])).toEqual(["a", ["bc"], "d"]);
  expect(joined(["a"], [])).toEqual(["a"]);
  expect(joined([], ["a"])).toEqual(["a"]);
  // A number, a truth value and a null are never cut.
  expect(joined([1], [2])).toEqual([1, 2]);
  expect(joined(["a"], [null, "b"])).toEqual(["a", null, "b"]);
  expect(joined({ a: "x", b: "y" }, { b: "z", c: "w" })).toEqual({ a: "x", b: "yz", c: "w" });
  expect(() => joined("a", ["b"])).toThrow("could not be read");
  expect(() => joined(1, 2)).toThrow("could not be read");
});

test("values without a column are a fault of the answer", () => {
  const weight = 18;
  expect(() => new RowAssembler([]).take({ values: ["a"], chunked: false, weight })).toThrow("could not be read");
});

test("a value and a row in very many parts are put together in time that grows with their size", async () => {
  const imports = 'import { RowAssembler } from "./rows";';
  const body = `
    const weight = 18;
    const text = [{ name: "j", type: { code: "JSON" } }];
    const object = new RowAssembler(text);
    const members = Object.fromEntries(Array.from({ length: 200_000 }, (_, at) => ["k" + at, null]));
    object.take({ values: [members], chunked: true, weight });
    const wide = new RowAssembler(Array.from({ length: 10_000 }, () => ({ name: "", type: { code: "INT64" } })));
    const started = performance.now();
    for (let at = 0; at < 300; at += 1) object.take({ values: [{ ["z" + at]: "a" }], chunked: true, weight });
    const [[whole]] = object.take({ values: [{ z299: "b" }], chunked: false, weight });
    let rows = 0;
    for (let at = 0; at < 600_000; at += 1) rows += wide.take({ values: ["1"], chunked: false, weight }).length;
    const took = performance.now() - started;
    process.stdout.write([Object.keys(whole).length, whole.z299, rows, took < 2_500 ? "in time" : took].join());`;
  expect(await inChild(imports, body, 512, 60_000)).toBe("200300,ab,60,in time");
}, 70_000);

test("a member of an object that goes on keeps its name, whatever it is called", () => {
  const head = Object.fromEntries([["a", "x"]]);
  const whole = joined(head, Object.fromEntries([["__proto__", ["p"]]])) as object;
  expect(Object.entries(joined(whole as never, Object.fromEntries([["__proto__", ["q"]]])) as object)).toEqual([
    ["a", "x"],
    ["__proto__", ["pq"]],
  ]);
});

test("a list that goes on behind a null keeps it", () => {
  expect(joined(["a", null], ["b"])).toEqual(["a", null, "b"]);
});

test("very many structs whose member's name is a number take little more memory than others", async () => {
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
  expect(await new Response(child.stdout).text()).toBe('{"structs":20000,"last":{"1000":1}}');
});
