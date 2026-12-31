/**
 * The row of a document that has too many items for values to be made of them (`src/document-text.ts`): the text of
 * each document and list in it is what JSON writes of the value a smaller document shows, over generated documents of
 * every BSON type, and how many items are too many, counted from the bytes.
 */
import { describe, expect, test } from "bun:test";
import { PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { BSON } from "mongodb";
import { eachElement, holdsElements, LIST, sizeOf, UNDEFINED } from "../../src/bson-elements";
import { keysOf, textRowOf } from "../../src/document-text";
import { serializeMongoDocument } from "../../src/values";

const NULL = 0x0a;

const decode = (bytes: Uint8Array): BSON.Document => BSON.deserialize(bytes, { bsonRegExp: true });
/** What a document of few items shows, which is what one of many has the text of. */
const shown = (bytes: Uint8Array): Record<string, unknown> => serializeMongoDocument(decode(bytes));

/** `row` with the JSON text of every value that is a document or a list. */
const asTexts = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === "object" && value !== null ? JSON.stringify(value) : value,
    ]),
  );

/** One element's bytes, written by hand: a type the driver's serializer does not write, or a name twice. */
const element = (type: number, name: string, value: Uint8Array = new Uint8Array()): Buffer =>
  Buffer.concat([Buffer.of(type), Buffer.from(`${name}\0`), value]);

function document(...elements: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat([Buffer.alloc(4), ...elements, Buffer.alloc(1)]);
  body.writeInt32LE(body.length);
  return body;
}

const int = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};

/** Numbers that look random and are the same at every run. */
function generator(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const TEXTS = ["", "plain", 'a "quoted" \\ text\u0001\n', "\u{1F600} é \u4e2d", "x".repeat(30), "\ud7ff\ufffd\ufeff"];

/**
 * A value of any BSON type, at most `depth` documents and lists deep. The `$id` of a reference is never one JavaScript
 * takes for false: the driver writes the other fields of such a reference by their class's own fields.
 */
function anyValue(random: (below: number) => number, depth: number): unknown {
  const nested = (): unknown => anyValue(random, depth - 1);
  const text = TEXTS[random(TEXTS.length)]!;
  const scalars: (() => unknown)[] = [
    () => null,
    () => random(2) === 0,
    () => random(1_000) - 500,
    () => (random(1_000_000) - 500_000) / 7,
    () => [Number.NaN, Infinity, -0, 1e300][random(4)],
    () => text,
    () => new Date((random(2_000_000) - 1_000_000) * 1e9),
    () => new Date(random(1_000_000)),
    () => new BSON.ObjectId(String(random(1_000_000)).padStart(24, "0")),
    () => BSON.Long.fromBits(random(2 ** 31), random(2 ** 31)),
    () => BSON.Long.fromNumber(random(1_000)),
    () => BSON.Decimal128.fromString(`${random(1_000)}.10`),
    () => new BSON.Timestamp({ t: random(1_000), i: random(9) }),
    () => new BSON.Binary(Buffer.alloc(random(9))),
    () => new BSON.UUID(Buffer.alloc(16, random(256)).fill(0x40, 6, 7).fill(0x80, 8, 9)),
    () => new BSON.BSONRegExp(`^${text.replaceAll("\0", "")}`, "i"),
    () => new BSON.Code(text),
    () => new BSON.BSONSymbol(text),
    () => new BSON.MinKey(),
    () => new BSON.MaxKey(),
  ];
  const containers: (() => unknown)[] = [
    () => Array.from({ length: random(6) }, nested),
    () => anyDocument(random, depth - 1),
    () => new BSON.Code(text, anyDocument(random, depth - 1)),
    () =>
      new BSON.DBRef(
        "people",
        [nested()] as unknown as BSON.ObjectId,
        [undefined, "shop"][random(2)],
        anyDocument(random, depth - 1),
      ),
    () => ({ $ref: "people", $id: null, more: nested() }),
    () => ({ $ref: "people", $id: 1, $other: nested() }),
    () => ({ $id: nested(), $ref: 5 }),
  ];
  const makers = depth > 0 && random(2) === 0 ? containers : scalars;
  return makers[random(makers.length)]!();
}

/** Keys of which none is one JavaScript moves. */
function anyDocument(random: (below: number) => number, depth: number): BSON.Document {
  const keys = ["a", "", 'q"\\', "é", "-1", "01", "a.b", "x".repeat(40), "\ufeffb"].filter(() => random(2) === 0);
  return Object.fromEntries(keys.map((key) => [key, anyValue(random, depth)]));
}

/** Makes some of the null elements of the document at `start`, at any depth, BSON's undefined ones. */
function undefineSome(bytes: Uint8Array, start: number, random: (below: number) => number): void {
  eachElement(bytes, start, (type, at, value) => {
    if (type === NULL && random(2) === 0) bytes[at] = UNDEFINED;
    if (holdsElements(type) && (type === LIST || type === 3)) undefineSome(bytes, value, random);
  });
}

describe("the texts of a document of many items", () => {
  test("are what JSON writes of the values a smaller one shows, whatever they hold", () => {
    const random = generator(42);
    for (let round = 0; round < 3_000; round += 1) {
      const bytes = BSON.serialize(anyDocument(random, 4));
      undefineSome(bytes, 0, random);
      const row = shown(bytes);
      const read = textRowOf(bytes, decode);
      expect(read.row).toEqual(asTexts(row));
      expect(Object.keys(read.row)).toEqual(Object.keys(row));
      expect(keysOf(bytes, decode, false)).toEqual(Object.keys(row));
      expect(read.textKeys).toEqual(
        Object.keys(row).filter((key) => typeof row[key] === "object" && row[key] !== null),
      );
    }
  });

  test("are so where they are longer than what is read at once, a value longer by itself among them", () => {
    const random = generator(7);
    const list = Array.from({ length: 20_000 }, () => anyValue(random, 2));
    const long = `é"${"y".repeat(100_000)}`;
    const bytes = BSON.serialize({
      list,
      mixed: { before: 1, long, after: [long, { long }], empty: [[], {}, [[]]] },
      empties: Array.from({ length: 30_000 }, () => []),
      long,
    });
    expect(textRowOf(bytes, decode).row).toEqual(asTexts(shown(bytes)));
  });

  test("hold a large reference and large code with its scope as the Extended JSON they show", () => {
    const random = generator(11);
    const many = Array.from({ length: 9_000 }, () => anyValue(random, 2));
    // The types of the driver know a reference to an ObjectId alone, where a server holds any value.
    const referenceTo = (id: unknown, more?: BSON.Document) =>
      new BSON.DBRef("people", id as BSON.ObjectId, "shop", more);
    const reference = referenceTo({ many }, { note: 'é"', inner: referenceTo(many) });
    const code = new BSON.Code('f("é")', { many, code: new BSON.Code("g", { many }) });
    const bytes = BSON.serialize({ reference, code, nested: [1, reference, { code }, 2] });
    undefineSome(bytes, 0, random);
    let mostAtOnce = 0;
    const { row, textKeys } = textRowOf(bytes, (part) => {
      mostAtOnce = Math.max(mostAtOnce, part.byteLength);
      return decode(part);
    });
    expect(row).toEqual(asTexts(shown(bytes)));
    expect(textKeys).toEqual(["nested"]);
    // The driver never makes values of more than 64 KiB of it at once, beside what frames them.
    expect(bytes.byteLength).toBeGreaterThan(1_048_576);
    expect(mostAtOnce).toBeLessThan(65_536 + 100);
  });

  test("hold a pointer of BSON's older versions as it shows", () => {
    const pointer = Buffer.concat([int(7), Buffer.from("people\0"), Buffer.alloc(12, 5)]);
    const bytes = document(element(LIST, "list", document(element(0x0c, "0", pointer), element(NULL, "1"))));
    expect(textRowOf(bytes, decode).row).toEqual(asTexts(shown(bytes)));
  });

  test("keep the order the fields of a document are stored in, and a field that is stored twice", () => {
    const nested = document(
      ...["b", "10", "9", "b", "__proto__"].map((name, value) => element(0x10, name, int(value))),
    );
    const bytes = document(element(3, "of", nested));
    expect(textRowOf(bytes, decode).row).toEqual({ of: '{"b":0,"10":1,"9":2,"b":3,"__proto__":4}' });
  });

  test("are written no further than a page can show, which refuses the row", () => {
    const list = Array.from({ length: 500_000 }, () => new BSON.MinKey());
    const { row } = textRowOf(
      BSON.serialize({ first: list, second: list, third: list, fourth: list, more: [1] }),
      decode,
    );
    expect(Object.keys(row)).toEqual(["first", "second", "third", "fourth"]);
    const lengths = Object.values(row).map((text) => (text as string).length);
    expect(lengths.reduce((sum, length) => sum + length)).toBeGreaterThan(PAGE_MAX_BYTES);
    expect(lengths.reduce((sum, length) => sum + length)).toBeLessThan(PAGE_MAX_BYTES + 1_048_576);
  });
});

describe("the keys of a document", () => {
  test("are in the order its row has them, one that is stored twice once", () => {
    const names = ["b", "10", "a", "9", "b", "__proto__", ""];
    const bytes = document(...names.map((name, value) => element(0x10, name, int(value))));
    expect(keysOf(bytes, decode, false)).toEqual(["9", "10", "b", "a", "__proto__", ""]);
    expect(keysOf(bytes, decode, false)).toEqual(Object.keys(shown(bytes)));
  });

  test("are those of a reference where the driver takes the whole document for one", () => {
    const bytes = BSON.serialize({ $ref: "people", $id: { a: 1 }, more: [1] });
    expect(keysOf(bytes, decode, false)).toEqual(Object.keys(shown(bytes)));
  });
});

describe("the items of a document", () => {
  test.each([
    ["none, of fields that hold no other", { a: 1, b: "text" }, 0],
    ["each member of a list", { a: [1, 2, 3] }, 3],
    ["each key of a document", { a: { b: 1, c: 2 } }, 2],
    ["one that is empty", { a: [], b: {} }, 2],
    ["those of every depth", { a: [[1], { b: [] }] }, 5],
    ["two for a binary value", { a: [new BSON.UUID(), new BSON.Binary()], b: new BSON.UUID() }, 5],
    ["those of the scope of code", { a: new BSON.Code("f", { b: 1, c: [2] }) }, 3],
  ])("are %s", (_, value, items) => {
    expect(sizeOf(BSON.serialize(value)).items).toBe(items);
  });

  // V8 holds the values of keys that are numbers in a list that reaches to the largest.
  test.each([
    ["0", 1 + 1],
    ["34", 1 + 2],
    ["1000", 1 + 35],
    ["1023", 1 + 36],
    ["1024", 1],
    ["01", 1],
    ["1e3", 1],
    ["-1", 1],
  ])("count for more in a document whose key is %s", (key, items) => {
    expect(sizeOf(BSON.serialize({ a: { [key]: 1 } })).items).toBe(items);
    expect(sizeOf(BSON.serialize({ a: new BSON.Code("f", { [key]: 1 }) })).items).toBe(items);
    expect(sizeOf(BSON.serialize({ [key]: 1 })).items).toBe(items - 1);
  });

  test.each([
    ["the list is as long as the largest asks for", ["1000", "0", "7"], 3 + 35],
    ["one reaches further past another, in whatever order they are stored", ["b", "1000", "2000"], 3 + 70],
    ["one lies too far past the others for a list", ["1000", "3000"], 2],
    ["the list would have over 5,000 places", ["1000", "2000", "3000", "4000"], 4],
  ])("count for more in a document of several such keys: %s", (_, keys, items) => {
    const nested = document(...[...keys].reverse().map((key) => element(0x10, key, int(1))));
    expect(sizeOf(document(element(3, "a", nested))).items).toBe(items);
  });

  test.each([
    ["a document in it says a length past its end", 7, 60],
    ["a document in it says a length before its end", 7, 12],
    ["a document in it does not end in a zero byte", 29, 1],
    ["a text in it says a length past its end", 14, 60],
  ])("are not told where %s", (_, at, byte) => {
    // {"a":{"b":"two","c":1}}: the document in it from 7 to 29, and the length of its text at 14.
    const bytes = BSON.serialize({ a: { b: "two", c: 1 } });
    expect(sizeOf(bytes)).toEqual({ members: 1, items: 2 });
    bytes[at] = byte;
    expect(sizeOf(bytes)).toEqual({ members: Number.NaN, items: Number.NaN });
    expect(() => decode(bytes)).toThrow();
  });

  test("are not told where a text in a document says a length below nothing, which leads back to itself", () => {
    const bytes = Buffer.from(BSON.serialize({ a: { b: "two", c: 1 } }));
    bytes.writeInt32LE(-7, 14);
    expect(sizeOf(bytes).items).toBeNaN();
    expect(() => decode(bytes)).toThrow();
  });

  test("are not told where the scope of code does not end with it", () => {
    const bytes = BSON.serialize({ a: new BSON.Code("f", { b: 1, c: 2 }) });
    // The scope begins after the lengths of both and of the code, and the code: at 7 + 4 + 4 + 2.
    expect(sizeOf(bytes).items).toBe(2);
    expect(bytes[17]).toBe(19);
    // Its first element alone, and what follows it a zero byte.
    bytes[17] = 12;
    bytes[17 + 11] = 0;
    expect(sizeOf(bytes).items).toBeNaN();
    expect(() => decode(bytes)).toThrow();
  });

  test("are not told of bytes that do not hold together, which the driver refuses", () => {
    const whole = BSON.serialize({ a: [1, "two"], b: new BSON.Code("f", { c: 1 }), d: /x/ });
    expect(sizeOf(whole)).toEqual({ members: 3, items: 3 });
    const random = generator(3);
    let broken = 0;
    for (let round = 0; round < 5_000; round += 1) {
      const bytes = Uint8Array.from(whole);
      bytes[random(bytes.length)] = random(256);
      if (!Number.isNaN(sizeOf(bytes).items)) continue;
      broken += 1;
      expect(() => decode(bytes)).toThrow();
    }
    expect(broken).toBeGreaterThan(1_000);
    expect(sizeOf(whole.subarray(0, 0)).members).toBeNaN();
  });
});
