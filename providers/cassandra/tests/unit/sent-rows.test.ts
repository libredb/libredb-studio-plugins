/**
 * The rows of a response read from its bytes: every cell as the driver's own decoder and `normalizeCassandraValue` read
 * it, and the collections of a row with too many items as the JSON text of that same value.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGE_MAX_BYTES, ROW_MAX_PARTS } from "@libredb/provider-sdk/calls";
import { types } from "cassandra-driver";
import { type CassandraColumnType, classifyCassandraError, normalizeCassandraValue } from "../../src/driver-transport";
import { type CellDecoder, SentRows } from "../../src/sent-rows";
import {
  cellOf,
  drawsFrom,
  encoderOf,
  list,
  listOf,
  map,
  mapOf,
  repeated,
  set,
  sized,
  T,
  tuple,
  udt,
  vector,
} from "../helpers/cells";
import { int } from "../helpers/fake-peer";

const V4 = encoderOf();

/** The rows `cells` under columns of `types`. */
function sent(types: readonly CassandraColumnType[], cells: readonly (readonly (Buffer | null)[])[], encoder = V4) {
  const body = Buffer.concat(cells.flat().map(sized));
  return new SentRows({ body, encoder }, cells.length, types, normalizeCassandraValue, classifyCassandraError);
}

/** What the driver and the package make of the cell together, or what they fail with. */
function shown(cell: Buffer | null, type: CassandraColumnType, encoder: CellDecoder = V4): unknown {
  return normalizeCassandraValue(encoder.decode(cell, type));
}

/** `value` to compare: the members of an object in their order, and a date by its time, since no invalid one equals another. */
function comparable(value: unknown): unknown {
  if (value instanceof Date) return { time: value.getTime() };
  if (Array.isArray(value)) return value.map(comparable);
  if (typeof value !== "object" || value === null || Buffer.isBuffer(value)) return value;
  return { members: Object.entries(value).map(([name, member]) => [name, comparable(member)]) };
}

/** The JSON of `value`, with a number that has none as the word a cell of its own shows. */
const textOf = (value: unknown): string =>
  JSON.stringify(value, (_, member: unknown) =>
    typeof member === "number" && !Number.isFinite(member) ? String(member) : member,
  );

/** A column by which every row is one with too many items: a list of so many empty ones. */
const HEAVY = list(list(T.int));
const empties = (count: number): Buffer => Buffer.concat([int(count), repeated(int(0), count)]);
const FILLER = empties(ROW_MAX_PARTS + 1);

const SCALARS: readonly CassandraColumnType[] = Object.values(T);
/** Vectors of items of one length and of a length each, of lists and of vectors. */
const float3 = Buffer.concat(
  [1.5, Number.NaN, -3].map((value) => {
    const bytes = Buffer.alloc(4);
    bytes.writeFloatBE(value);
    return bytes;
  }),
);
const vint = (content: Buffer): Buffer =>
  Buffer.concat([
    content.length < 128
      ? Buffer.from([content.length])
      : Buffer.from([0x80 | (content.length >> 8), content.length & 0xff]),
    content,
  ]);
const long = (count: number): Buffer =>
  Buffer.concat([Buffer.from([0xc0 | (count >> 16), (count >> 8) & 0xff, count & 0xff]), Buffer.alloc(count, "y")]);
const VECTORS: readonly (readonly [CassandraColumnType, Buffer])[] = [
  [vector("FloatType", 3), float3],
  [
    vector("UTF8Type", 4),
    Buffer.concat([vint(Buffer.from('a"b')), vint(Buffer.alloc(0)), vint(Buffer.alloc(300, "x")), long(70_000)]),
  ],
  [vector("ListType(Int32Type)", 2), Buffer.concat([vint(listOf([int(1), int(2)])), vint(listOf([]))])],
  [vector("VectorType(FloatType , 3)", 2), Buffer.concat([float3, float3])],
  [list(vector("FloatType", 3)), listOf([float3, float3])],
];

/** Types of every kind, one in the other. */
const NESTED: readonly CassandraColumnType[] = [
  ...SCALARS.flatMap((type) => [list(type), set(type), map(type, T.int), map(T.varchar, type)]),
  map(T.int, T.varchar),
  map(list(T.int), T.varchar),
  map(tuple(T.int, T.varchar), T.varchar),
  map(udt({ a: T.int }), T.varchar),
  tuple(T.int, T.varchar, list(T.double), map(T.varchar, T.timestamp)),
  udt({ street: T.varchar, "10": T.int, "2": T.bigint, __proto__x: T.blob, number: list(T.varint) }),
  list(map(T.int, list(tuple(T.float, T.duration)))),
  map(T.varchar, udt({ a: map(T.int, T.varchar), b: list(list(T.varchar)) })),
];

test("the codes of the types are the driver's", () => {
  const { duration: _, unknown, ...scalars } = T;
  const nested = { list: list(T.int), map: map(T.int, T.int), set: set(T.int), tuple: tuple(T.int), udt: udt({}) };
  const { ...codes }: Record<string, unknown> = types.dataTypes;
  for (const [name, { code }] of Object.entries({ ...scalars, ...nested, custom: unknown })) {
    expect([name, codes[name]]).toEqual([name, code]);
  }
});

describe("a cell read from its bytes", () => {
  test.each([2, 4])("is the value the driver and the package make of it, over the protocol's version %p", (version) => {
    const encoder = encoderOf(version);
    const draw = drawsFrom(7);
    // Version 2 writes the lengths of a collection in two bytes, so what this file writes is one of its scalars there.
    const types = version === 2 ? SCALARS : [...SCALARS, ...NESTED];
    for (let round = 0; round < 40; round += 1) {
      const cells = types.map((type) => cellOf(type, draw));
      const [row] = sent(types, [cells], encoder).read(1);
      for (const [index, type] of types.entries()) {
        expect(comparable(row![index])).toEqual(comparable(shown(cells[index]!, type, encoder)));
      }
    }
  });

  test("a collection whose lengths take two bytes is read by them", () => {
    const encoder = encoderOf(2);
    const cell = Buffer.from([0, 2, 0, 1, 0x61, 0, 1, 0x62]);
    const entry = Buffer.from([0, 1, 0, 1, 0x61, 0, 1, 0x62]);
    const types = [list(T.varchar), map(T.varchar, T.varchar)];
    expect(sent(types, [[cell, entry]], encoder).read(1)).toEqual([[["a", "b"], { a: "b" }]]);
    expect(shown(entry, types[1]!, encoder)).toEqual({ a: "b" });
  });

  test("a vector is a list of its items, whether they are of one length or not", () => {
    const [row] = sent(
      VECTORS.map(([type]) => type),
      [VECTORS.map(([, cell]) => cell)],
    ).read(1);
    expect(row).toEqual(VECTORS.map(([type, cell]) => shown(cell, type)));
    expect(row![2]).toEqual([[1, 2], []]);
  });

  test("the values of a whole response are the ones of its rows, however many items they have", () => {
    const rows = [
      [int(1), empties(1)],
      [int(2), empties(ROW_MAX_PARTS + 1)],
    ];
    const values = sent([T.int, HEAVY], rows).values();
    expect(values.length).toBe(2);
    expect((values[1]![1] as unknown[]).length).toBe(ROW_MAX_PARTS + 1);
  });

  test.each<[string, CassandraColumnType, Buffer]>([
    ["a number that is cut", T.int, Buffer.from([1, 2])],
    ["a list that is cut", list(T.int), Buffer.from([0, 0, 0, 2, 0, 0, 0, 4, 0, 0, 0, 1])],
    ["a list that is cut in an item", list(T.int), Buffer.from([0, 0, 0, 1, 0, 0, 0, 4, 0, 0])],
    ["a map that is cut", map(T.int, T.int), Buffer.from([0, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 1])],
    ["a vector that is cut", vector("FloatType", 4), float3],
    ["a vector that goes on", vector("FloatType", 2), float3],
    ["a vector of texts that is cut", vector("UTF8Type", 1), Buffer.from([5, 0x61])],
    ["an empty vector", vector("FloatType", 3), Buffer.alloc(0)],
    ["a vector of a class nobody knows", vector("FooType", 3), float3],
    ["a type nobody knows", { code: 0x77 }, Buffer.from([1])],
  ])("%s fails as the driver tells it", (_, type, cell) => {
    let failure: unknown;
    try {
      shown(cell, type);
    } catch (error) {
      failure = classifyCassandraError(error);
    }
    expect(failure).toBeDefined();
    const read = () => sent([type], [[cell]]).read(1);
    expect(read).toThrow(failure as Error);
  });

  /** A user-defined type and a tuple with an item whose type nobody knows, where they have none of it and where a null. */
  const [known, unknown] = [sized(int(7)), vector("FooType", 3)];
  test.each<[string, CassandraColumnType, Buffer]>([
    ["a field that did not come", udt({ n: T.int, x: list(unknown) }), known],
    ["a null field", udt({ x: unknown, n: T.int }), Buffer.concat([sized(null), known])],
    ["an item past the end of a tuple", tuple(T.int, unknown), known],
    ["an item of an empty list", list(unknown), listOf([])],
    ["a null value of a map", map(T.int, unknown), mapOf([[int(1), null]])],
  ])("a type nobody knows is no failure for %s, as value and as text", (_, type, cell) => {
    const value = shown(cell, type);

    expect(sent([type], [[cell]]).read(1)).toEqual([[value]]);
    expect(sent([type, HEAVY], [[cell, FILLER]]).read(1)[0]![0]).toBe(textOf(value));
  });

  test("a row that ends before its cells do fails, and a null cell of a type nobody knows does not", () => {
    const cut = new SentRows(
      { body: Buffer.concat([int(8), int(1)]), encoder: V4 },
      1,
      [T.bigint],
      normalizeCassandraValue,
      classifyCassandraError,
    );
    expect(() => cut.read(1)).toThrow("Trying to access beyond buffer length");
    expect(sent([vector("FooType", 3), { code: 0x77 }], [[null, null]]).read(1)).toEqual([[null, null]]);
  });
});

describe("a part of the rows", () => {
  /** Rows of 8 bytes each. */
  const eights = Array.from({ length: 10 }, (_, n) => [int(n)]);

  test("is as many as take the bytes asked for, and one at least", () => {
    const rows = sent([T.int], eights);
    expect(rows.left).toBe(10);
    expect(rows.read(24)).toEqual([[0], [1], [2]]);
    expect(rows.read(23)).toEqual([[3], [4]]);
    expect(rows.read(0)).toEqual([[5]]);
    expect(rows.left).toBe(4);
    expect(rows.read(1000)).toEqual([[6], [7], [8], [9]]);
    expect(rows.left).toBe(0);
    expect(rows.read(1000)).toEqual([]);
  });

  test("holds none of the rows it answered", async () => {
    const answered: WeakRef<object>[] = [];
    const held: SentRows[] = [];
    const readOne = () => {
      const rows = sent([T.int], eights);
      answered.push(new WeakRef(rows.read(8)[0]!));
      held.push(rows);
    };
    for (let at = 0; at < 100; at += 1) readOne();
    await Bun.sleep(0);
    Bun.gc(true);
    expect(answered.filter((row) => row.deref() !== undefined).length).toBeLessThan(10);
    expect(held.every((rows) => rows.left === 9)).toBe(true);
  });
});

describe("a row with too many items", () => {
  test("shows each of its collections as the JSON of its value, and its other cells as they are", () => {
    const draw = drawsFrom(11);
    const types = [...SCALARS, ...NESTED, ...VECTORS.map(([type]) => type)];
    /** A cell with no date that JavaScript has none for in it, which is refused (below). */
    const dated = (type: CassandraColumnType): Buffer | null => {
      for (;;) {
        const cell = cellOf(type, draw);
        if (!JSON.stringify(comparable(shown(cell, type)) ?? null).includes('{"time":null}')) return cell;
      }
    };
    for (let round = 0; round < 12; round += 1) {
      const cells = types.map((type, index) => VECTORS[index - SCALARS.length - NESTED.length]?.[1] ?? dated(type));
      const rows = sent([...types, HEAVY], [[...cells, FILLER]]);
      const [row] = rows.read(1);
      for (const [index, type] of types.entries()) {
        const value = shown(cells[index]!, type);
        if (index < SCALARS.length || value === null) expect(comparable(row![index])).toEqual(comparable(value));
        else expect(row![index]).toBe(textOf(value));
      }
      expect(row!.at(-1)).toBe(`[${"[],".repeat(ROW_MAX_PARTS)}[]]`);
      expect(rows.textPlaces.has(0)).toBe(false);
      expect(rows.textPlaces.has(types.length)).toBe(true);
    }
  });

  test.each([
    ["a list", list(T.varchar)],
    ["a map", map(T.varchar, T.varchar)],
  ])("%s that says it has 2,000,000,000 items and ends before them fails", (_, type) => {
    const rows = sent([type], [[Buffer.concat([int(2_000_000_000), int(1)])]]);
    expect(() => rows.read(1)).toThrow(/out of range|outside buffer bounds/);
  });

  test("a null and an empty collection in it are null, and their columns are not told", () => {
    const rows = sent([list(T.int), list(T.int), HEAVY], [[null, Buffer.alloc(0), FILLER]]);
    expect(rows.read(1)[0]!.slice(0, 2)).toEqual([null, null]);
    expect([...rows.textPlaces]).toEqual([2]);
  });

  /** A list of tuples of three items, each of which is four parts: the tuple and what is in it. */
  const triples = (count: number) => [int(count), repeated(repeated(int(1), 3), count)];
  test.each<[string, CassandraColumnType, (parts: number) => Buffer]>([
    ["the items of a list", list(T.tinyint), (n) => Buffer.concat([int(n), repeated(Buffer.from([1]), n)])],
    [
      "lists, each an item, with their items",
      HEAVY,
      (n) =>
        listOf([
          ...Array.from({ length: Math.floor(n / 2) - 1 }, () => int(0)),
          listOf([int(1), int(2)].slice(0, 1 + (n % 2))),
        ]),
    ],
    [
      "maps, each an item, with their entries",
      list(map(T.int, T.int)),
      (n) =>
        Buffer.concat([
          int(n - 100_000),
          repeated(mapOf([[int(1), int(1)]]), 100_000),
          repeated(Buffer.alloc(0), n - 200_000),
        ]),
    ],
    [
      "tuples with their items",
      list(tuple(T.int, T.int, T.int)),
      (n) =>
        Buffer.concat(
          [...triples(Math.floor(n / 4)), repeated(Buffer.alloc(0), n % 4)].with(0, int(Math.floor(n / 4) + (n % 4))),
        ),
    ],
    ["the items of a vector", vector("BooleanType", 1), (n) => Buffer.alloc(n, 1)],
    [
      "the values of a map",
      map(T.int, list(T.int)),
      (n) => mapOf([[int(1), Buffer.concat([int(n - 1), repeated(int(1), n - 1)])]]),
    ],
  ])("%s are counted: 250,000 are values and one more is text", (_, type, cell) => {
    const typeOf = (parts: number) => (type.info?.toString().includes("Vector") ? vector("BooleanType", parts) : type);
    const at = (parts: number) => sent([typeOf(parts)], [[cell(parts)]]).read(1)[0]![0];
    expect(typeof at(ROW_MAX_PARTS)).toBe("object");
    expect(typeof at(ROW_MAX_PARTS + 1)).toBe("string");
  });

  test("the items of a vector in a vector are counted", () => {
    // 250 vectors of 999 are 250,000 items with themselves.
    const at = (vectors: number) =>
      sent([vector("VectorType(BooleanType , 999)", vectors)], [[Buffer.alloc(999 * vectors, 1)]]).read(1)[0]![0];
    expect(typeof at(250)).toBe("object");
    expect(typeof at(251)).toBe("string");
  });

  test("the items of its collections count together, and one row's do not count for the next", () => {
    const half = Buffer.concat([int(125_000), repeated(int(1), 125_000)]);
    const more = Buffer.concat([int(125_001), repeated(int(1), 125_001)]);
    const types = [list(T.int), list(T.int)];
    const rows = sent(types, [
      [half, half],
      [half, more],
      [half, half],
    ]);
    expect(rows.read(1).map((row) => row.map((cell) => typeof cell))).toEqual([["object", "object"]]);
    expect(rows.textPlaces.size).toBe(0);
    expect(rows.read(1).map((row) => row.map((cell) => typeof cell))).toEqual([["string", "string"]]);
    expect(rows.read(1).map((row) => row.map((cell) => typeof cell))).toEqual([["object", "object"]]);
  });

  test("the keys of a map come as an object has them: indexes by number, and one name once with its last value", () => {
    const keys = ["b", "10", "a", "9", "__proto__", "10", "4294967295", "4294967294", "01", "b"];
    const entries = keys.map((key, index) => [Buffer.from(key), int(index)] as const);
    const [value] = sent([map(T.varchar, T.int)], [[mapOf(entries)]]).read(1)[0]!;
    expect(Object.entries(value as object)).toEqual([
      ["9", 3],
      ["10", 5],
      ["4294967294", 7],
      ["b", 9],
      ["a", 2],
      ["__proto__", 4],
      ["4294967295", 6],
      ["01", 8],
    ]);
    const rows = sent([map(T.varchar, T.int), HEAVY], [[mapOf(entries), FILLER]]);
    expect(rows.read(1)[0]![0]).toBe('{"9":3,"10":5,"4294967294":7,"b":9,"a":2,"__proto__":4,"4294967295":6,"01":8}');
  });

  test("a map and a user-defined type keep a list under `__proto__`, which the driver makes their prototype", () => {
    // Set by its name, since a literal's `__proto__` is no field.
    const fields = Object.fromEntries([
      ["7", T.int],
      ["__proto__", list(T.int)],
    ]);
    const types = [map(T.varchar, list(T.int)), udt(fields)];
    const cells = [
      mapOf([[Buffer.from("__proto__"), listOf([])]]),
      Buffer.concat([sized(int(1)), sized(listOf([int(2)]))]),
    ];
    const values = sent(types, [cells]).read(1)[0]!;
    const members: [string, unknown][][] = [
      [["__proto__", []]],
      [
        ["7", 1],
        ["__proto__", [2]],
      ],
    ];
    expect(values.map((value) => Object.entries(value as object))).toEqual(members);
    expect(
      sent([...types, HEAVY], [[...cells, FILLER]])
        .read(1)[0]!
        .slice(0, 2),
    ).toEqual(['{"__proto__":[]}', '{"7":1,"__proto__":[2]}']);
  });

  test("a date that JavaScript has none for fails the row, as in a cell of its own, and is no null", () => {
    const past = Buffer.alloc(8);
    past.writeBigInt64BE(BigInt("8640000000000001"));

    const rows = sent([list(T.timestamp), HEAVY], [[listOf([past]), FILLER]]);

    expect(() => rows.read(1)).toThrow("The value codec cannot encode an invalid Date");
  });

  test("a long blob in a list is written as its bytes are listed", () => {
    const blob = Buffer.from(Array.from({ length: 10_000 }, (_, n) => n % 256));
    const rows = sent([list(T.blob), HEAVY], [[listOf([blob, Buffer.alloc(0)]), FILLER]]);
    expect(rows.read(1)[0]![0]).toBe(JSON.stringify([blob, Buffer.alloc(0)]));
  });

  test("a text longer than a page is not written on, nor is any after it", () => {
    // 3 million doubles of 18 characters each.
    const third = Buffer.alloc(8);
    third.writeDoubleBE(1 / 3);
    const doubles = Buffer.concat([int(2_000_000), repeated(third, 2_000_000)]);
    const rows = sent([list(T.double), list(T.double), T.int], [[doubles, doubles, int(7)]]);
    const [first, second, last] = rows.read(1)[0]! as [string, string, number];
    expect(first.length).toBeGreaterThan(PAGE_MAX_BYTES);
    expect(first.length).toBeLessThan(PAGE_MAX_BYTES + 100);
    expect(second).toBe("");
    expect(last).toBe(7);
  });
});

test("maps under large numbers and maps of millions of entries fit a small old space, and read bytes are let go", async () => {
  // As lists of members up to its number each of the first would take 12 KB, and as an object the second 300 MB.
  const work = mkdtempSync(join(tmpdir(), "cassandra-cells-"));
  try {
    const entry = join(work, "child.ts");
    const from = (path: string) => JSON.stringify(join(import.meta.dir, "..", path));
    writeFileSync(
      entry,
      `import { classifyCassandraError, normalizeCassandraValue } from ${from("../src/driver-transport.ts")};
import { SentRows } from ${from("../src/sent-rows.ts")};
import { encoderOf, list, map, mapOf, repeated, sized, T } from ${from("helpers/cells.ts")};
import { int } from ${from("helpers/fake-peer.ts")};
const read = (type, cell) => new SentRows({ body: sized(cell), encoder: encoderOf() }, 1, [type], normalizeCassandraValue, classifyCassandraError).read(1)[0][0];
const sparse = read(list(map(T.int, T.int)), Buffer.concat([int(125_000), repeated(mapOf([[int(1000), int(1)]]), 125_000)]));
console.log(sparse.length, JSON.stringify(sparse[124_999]));
const entries = Buffer.alloc(16 * 1_500_000);
for (let n = 0; n < 1_500_000; n += 1) {
  entries.writeInt32BE(4, n * 16);
  entries.writeInt32BE(n * 7, n * 16 + 4);
  entries.writeInt32BE(4, n * 16 + 8);
  entries.writeInt32BE(1, n * 16 + 12);
}
const text = read(map(T.int, T.int), Buffer.concat([int(1_500_000), entries]));
console.log(text.slice(0, 20), text.slice(-13));
const readToTheEnd = Array.from({ length: 10 }, () => {
  const rows = new SentRows({ body: sized(Buffer.alloc(2 ** 23)), encoder: encoderOf() }, 1, [T.blob], () => null, classifyCassandraError);
  rows.read(1);
  return rows;
});
globalThis.gc();
await new Promise(setImmediate);
globalThis.gc();
// The bytes of the map's entries stand here still, and those of ten rows would be 84 MB more.
console.log(readToTheEnd.length, process.memoryUsage().arrayBuffers < 2 ** 25);
`,
    );
    const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", outdir: work });
    expect(built.success).toBe(true);
    const node = Bun.spawnSync(
      [Bun.which("node")!, "--expose-gc", "--max-old-space-size=128", join(work, "child.js")],
      {
        stderr: "inherit",
        timeout: 60_000,
      },
    );
    expect(node.stdout.toString()).toBe(`125000 {"1000":1}\n{"0":1,"7":1,"14":1, "10499993":1}\n10 true\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
