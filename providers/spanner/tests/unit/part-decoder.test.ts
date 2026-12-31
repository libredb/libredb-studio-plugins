/**
 * The decoder of a result's parts: it reads what the loader's own decoder reads, value for value, and it counts a
 * value before it builds it. Each bound is met in a process of its own with a small heap.
 */
import { describe, expect, test } from "bun:test";
import { readPart, ResultBudget } from "../../src/part-decoder";
import { inChild } from "../helpers/child";
import { type FakePart, services, type Value, value } from "../helpers/fake-spanner";

const method = services().ExecuteStreamingSql as unknown as {
  readonly responseSerialize: (part: object) => Buffer;
  readonly responseDeserialize: (bytes: Buffer) => {
    readonly values: readonly unknown[];
    readonly chunked_value: boolean;
  };
};
const encode = (part: FakePart | object): Buffer => method.responseSerialize(part);
const decode = (part: FakePart | object) => readPart(encode(part), new ResultBudget());

/** What the loader makes of a value, as plain JavaScript. */
function plain(from: unknown): unknown {
  const held = from as { kind?: string } & Record<string, unknown>;
  const [name] = Object.keys(held).filter((key) => key !== "kind");
  if (name === undefined || name === "nullValue") return null;
  const one = held[name] as { values?: unknown[]; fields?: Record<string, unknown> };
  if (name === "listValue") return (one.values ?? []).map(plain);
  if (name === "structValue")
    return Object.fromEntries(Object.entries(one.fields ?? {}).map(([k, v]) => [k, plain(v)]));
  return one;
}

/** A generator of numbers that is the same on every run. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

const next = random(7);
const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)] as T;
function made(depth: number): Value {
  const kind = depth > 4 ? Math.floor(next() * 4) : Math.floor(next() * 6);
  if (kind === 0) return { nullValue: 0 };
  if (kind === 1) return { numberValue: pick([0, -0.5, 1e300, 3.25, -1]) };
  if (kind === 2) return { boolValue: next() > 0.5 };
  if (kind === 3) return { stringValue: pick(["", "ığ", "\u{1f600}", "x".repeat(300), "NaN", "\u0000"]) };
  const count = Math.floor(next() * 4);
  if (kind === 4) return { listValue: { values: Array.from({ length: count }, () => made(depth + 1)) } };
  const fields = Array.from({ length: count }, (_, at) => [pick(["a", "b", "", "k"]) + at, made(depth + 1)] as const);
  return { structValue: { fields: Object.fromEntries(fields) } };
}

test("reads 2,000 generated parts as the loader reads them", () => {
  for (let time = 0; time < 2_000; time += 1) {
    const bytes = encode({
      values: Array.from({ length: Math.floor(next() * 6) }, () => made(0)),
      chunked_value: next() > 0.5,
    });
    const whole = method.responseDeserialize(bytes);
    const { values, chunked } = readPart(bytes, new ResultBudget());
    expect(values as unknown[]).toEqual(whole.values.map(plain));
    expect(chunked).toBe(whole.chunked_value);
  }
});

test("reads the columns with their types, and the count of changed rows", () => {
  const type = {
    code: "ARRAY",
    array_element_type: {
      code: "STRUCT",
      struct_type: { fields: [{ name: "a", type: { code: "NUMERIC", type_annotation: "PG_NUMERIC" } }] },
    },
  };
  const fields = [
    { name: "s", type },
    { name: "", type: { code: "PROTO", proto_type_fqn: "shop.Order" } },
  ];
  const part = decode({ metadata: { row_type: { fields } }, stats: { row_count_exact: "9007199254740991" } });
  expect(part).toMatchObject({
    values: [],
    chunked: false,
    changedRows: 9_007_199_254_740_991,
    fields: [
      {
        name: "s",
        type: {
          code: "ARRAY",
          element: { code: "STRUCT", fields: [{ name: "a", type: { code: "NUMERIC", annotation: "PG_NUMERIC" } }] },
        },
      },
      { name: "", type: { code: "PROTO", protoName: "shop.Order" } },
    ],
  });
});

test("passes over fields it does not know, and a code it does not know is named by its number", () => {
  const bytes = encode({ values: [value("a")] });
  // Field 900 as a number, field 901 with a length.
  const unknown = Buffer.from([0xa0, 0x38, 5, 0xaa, 0x38, 2, 1, 2]);
  expect(readPart(Buffer.concat([unknown, bytes, unknown]), new ResultBudget()).values).toEqual(["a"]);
  // The metadata, its row type, one field, its type, and the code 99 in it.
  const typed = Buffer.from([0x0a, 8, 0x0a, 6, 0x0a, 4, 0x12, 2, 0x08, 99]);
  expect(readPart(typed, new ResultBudget()).fields).toEqual([{ name: "", type: { code: "TYPE_99" } }]);
});

test("a member called __proto__ is a member like any other", () => {
  // `fields` of a struct as pairs, since an object literal cannot hold the name.
  const fields = Object.fromEntries([["__proto__", value("x")]]);
  const [read] = decode({ values: [{ structValue: { fields } }] }).values;
  expect(Object.entries(read as object)).toEqual([["__proto__", "x"]]);
  expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
});

test.each([[[0x12, 5, 0x1a, 1]], [[0x12, 4, 0x1a, 9, 97, 98]], [[0x12]], [[0x12, 3, 0x32, 1, 0x0a]], [[0x0f]]])(
  "bytes that are cut or lie about a length fail, case %#",
  (bytes) => {
    expect(() => readPart(Buffer.from(bytes), new ResultBudget())).toThrow();
  },
);

describe("a bound", () => {
  test("is kept by the budget, and told in the package's words", () => {
    const budget = new ResultBudget(2);
    expect(() => readPart(encode({ values: [value(1), value(2), value(3)] }), budget)).toThrow("more than 2 values");
    expect(budget.failure?.kind).toBe("byte-budget-refusal");
  });

  test("runs on through the parts of one result", () => {
    const budget = new ResultBudget(3);
    const bytes = encode({ values: [value(1), value(2)] });
    readPart(bytes, budget);
    expect(() => readPart(bytes, budget)).toThrow("more than 3 values");
  });

  const IMPORTS = 'import { readPart, ResultBudget } from "./part-decoder";';
  /** Prints the refusal of `bytes`, sent as parts until one is refused, and how much memory the parts took. */
  const TRY = `
    const budget = new ResultBudget(); const held = [];
    try { for (let at = 0; at < 100000; at += 1) held.push(readPart(bytes, budget)); console.log("taken"); }
    catch (error) { console.log(error.message); }`;
  const varint = `const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128); out.push(n); return Buffer.from(out); };
    const sized = (tag, body) => Buffer.concat([Buffer.from([tag]), varint(body.length), body]);`;

  test("of 3,000,000 values holds for the smallest of them, on their own and in a list", async () => {
    const nulls = "const bytes = Buffer.alloc(200000, Buffer.from([0x12, 0]));";
    expect(await inChild(IMPORTS, nulls + TRY)).toContain("more than 3,000,000 values");
    const list = `${varint} const bytes = sized(0x12, sized(0x32, Buffer.alloc(32000000, Buffer.from([0x0a, 0]))));`;
    expect(await inChild(IMPORTS, list + TRY)).toContain("more than 3,000,000 values");
  }, 60_000);

  test("of 256 MiB of text holds for a text of ASCII and for one that is not", async () => {
    for (const letter of ["x", "é"]) {
      const text = `${varint} const bytes = sized(0x12, sized(0x1a, Buffer.from("${letter}".repeat(4000000))));`;
      // oxlint-disable-next-line no-await-in-loop -- one child at a time.
      expect(await inChild(IMPORTS, text + TRY, 768)).toContain("more than 256 MiB of values");
    }
  }, 60_000);

  test("of 64 levels holds for lists, objects and types", async () => {
    const nested = (tag: string) =>
      `${varint} let body = Buffer.alloc(0); for (let at = 0; at < 20000; at += 1) body = ${tag}; const bytes = sized(0x12, body);`;
    expect(await inChild(IMPORTS, nested("sized(0x32, sized(0x0a, body))") + TRY)).toContain("64 levels deep");
    expect(await inChild(IMPORTS, nested("sized(0x2a, sized(0x0a, sized(0x12, body)))") + TRY)).toContain(
      "64 levels deep",
    );
    const types = `${varint} let body = Buffer.alloc(0); for (let at = 0; at < 20000; at += 1) body = sized(0x12, body); const bytes = sized(0x0a, sized(0x0a, sized(0x0a, sized(0x12, body))));`;
    expect(await inChild(IMPORTS, types + TRY)).toContain("64 levels deep");
  }, 60_000);

  test("of 10,000 columns holds", () => {
    const field = Buffer.from([0x0a, 0]);
    const inner = Buffer.alloc(20_002, field);
    const row = Buffer.concat([Buffer.from([0x0a, 0xa2, 0x9c, 0x01]), inner]);
    const bytes = Buffer.concat([Buffer.from([0x0a, 0xa6, 0x9c, 0x01]), row]);
    expect(() => readPart(bytes, new ResultBudget())).toThrow("more than 10,000 columns");
  });
});
