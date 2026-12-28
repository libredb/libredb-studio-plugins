/**
 * The scan of a large record: what it answers beside what the driver and the cell bound make of the same record.
 *
 * Every record is written as a server writes it (tests/helpers/packstream.ts), scanned, and read by the driver's own
 * protocol, as the client does. The scan may withhold only what the cell bound replaces anyway, so each case asks for
 * the answer without the scan too.
 */
import { describe, expect, test } from "bun:test";
import { boundedJsonCell } from "../../src/record-values";
import { MAX_CELL_DEPTH, MAX_CELL_JSON_BYTES, MAX_ROW_BYTES, MAX_ROW_VALUES, RecordScan } from "../../src/record-scan";
import { driverReads, Float, pack, Raw, record, Struct } from "../helpers/packstream";

const BIG = MAX_CELL_JSON_BYTES + 1;

/** The record the scan of `message` answers, handed `part` bytes at a time. */
function scanned(message: Buffer, part = message.length): Buffer {
  const scan = new RecordScan();
  for (let at = 0; at < message.length; at += part) scan.write(message.subarray(at, at + part));
  return scan.end();
}

/** A record's cells as the client answers them. */
const cellsOf = (message: Buffer) => (driverReads(message).fields[0] as unknown[]).map((cell) => boundedJsonCell(cell));

const node = (properties: unknown) => new Struct(0x4e, [1, ["Person", "Müdür"], properties, "4:db:1"]);
const relationship = (properties: unknown) =>
  new Struct(0x52, [10, 1, 2, "KNOWS", properties, "5:db:10", "4:db:1", "4:db:2"]);
const unbound = (properties: unknown) => new Struct(0x72, [10, "KNOWS", properties, "5:db:10"]);
const path = (properties: unknown) =>
  new Struct(0x50, [[node(properties), new Struct(0x4e, [2, [], {}, "4:db:2"])], [unbound(properties)], [1, 1]]);

/** One value of every type the server writes, and each at the sizes its marker changes at. */
const VALUES: Readonly<Record<string, unknown>> = {
  null: null,
  true: true,
  false: false,
  "tiny integers": [0, 9, 10, 99, 100, 127, -1, -9, -10, -16],
  "8 bit integers": [-17, -99, -100, -128],
  "16 bit integers": [128, 999, 32767, -129, -32768],
  "32 bit integers": [32768, 2147483647, -32769, -2147483648],
  "64 bit integers": [
    BigInt("2147483648"),
    BigInt("9007199254740991"),
    BigInt("9007199254740992"),
    BigInt("-9007199254740992"),
    BigInt("-9223372036854775808"),
  ],
  floats: [1.5, new Float(1), new Float(-0), 1e300, 5e-324, 0.1 + 0.2],
  "floats that are not finite": [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
  texts: ["", "a", "fifteen bytes..", "sixteen bytes...", 'ç\n\u0001"\\', "x".repeat(300), "y".repeat(70_000)],
  bytes: [Buffer.alloc(0), Buffer.from([0, 9, 200]), Buffer.alloc(300, 7), Buffer.alloc(70_000, 1)],
  lists: [[], [1], Array.from({ length: 300 }, () => 1), Array.from({ length: 70_000 }, () => null)],
  maps: [{}, { a: 1 }, Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i]))],
  "a node": node({ name: "Alice", tags: ["a", "b"] }),
  "a node without anything": new Struct(0x4e, [0, [], {}, ""]),
  "a relationship": relationship({ since: 2020 }),
  "a path": path({ name: "Alice" }),
  "a 2D point": new Struct(0x58, [7203, 1.5, 2.5]),
  "a 3D point": new Struct(0x59, [9157, 1.5, 2.5, 3.5]),
  "a date": new Struct(0x44, [19_000]),
  "a time": new Struct(0x54, [1_000_000_000, 3600]),
  "a local time": new Struct(0x74, [1_000_000_000]),
  "a local date time": new Struct(0x64, [1_700_000_000, 5]),
  "a date time": new Struct(0x49, [1_700_000_000, 5, 3600]),
  "a date time with a zone": new Struct(0x69, [1_700_000_000, 5, "Europe/Istanbul"]),
  "a duration": new Struct(0x45, [1, 2, 3, 4]),
};

/** `value` `lists` lists deep. */
function wrapped(value: unknown, lists: number): unknown {
  let out = value;
  for (let i = 0; i < lists; i++) out = [out];
  return out;
}

describe("a record of every type", () => {
  test.each(Object.keys(VALUES))("%s passes unchanged, and beside enough of it to be too large is replaced", (name) => {
    const value = VALUES[name];
    const message = record([value, "after"]);
    expect(scanned(message).equals(message)).toBe(true);

    // Enough of the value that its JSON is past the bound, as the cell bound itself counts it.
    const copies = Math.ceil((1.2 * MAX_CELL_JSON_BYTES) / Math.max(1, boundedJsonCell(driverCell(value)).bytes)) + 1;
    const many = record([1, Array.from({ length: copies }, () => new Raw(pack(value))), "after"]);
    const [first, large, last] = cellsOf(scanned(many));
    expect(first).toEqual({ value: 1, bytes: 1 });
    expect(large.replaced).toBe("size");
    expect(last.value).toBe("after");
    const actual = Number(/(\d+) bytes>$/.exec(String(cellsOf(many)[1].value))![1]);
    const stated = Number(/(\d+) bytes>$/.exec(String(large.value))![1]);
    expect(stated).toBeLessThanOrEqual(actual);
  });

  const driverCell = (value: unknown) => (driverReads(record([value])).fields[0] as unknown[])[0];

  test("cut at every byte it is the same record", () => {
    const small = Object.entries(VALUES).filter(([, value]) => pack(value).length < 5_000);
    const message = record(small.map(([, value]) => value));
    for (let part = 1; part < 40; part++) expect(scanned(message, part).equals(message)).toBe(true);
    for (let at = 1; at < message.length; at++) {
      const scan = new RecordScan();
      scan.write(message.subarray(0, at));
      scan.write(message.subarray(at));
      expect(scan.end().equals(message)).toBe(true);
    }
  });

  test("the driver reads the record the scan answers as it reads the server's", () => {
    const message = record(Object.values(VALUES));
    expect(cellsOf(scanned(message, 1000))).toEqual(cellsOf(message));
  });
});

describe("the cell bound", () => {
  test("a text at the bound passes, one byte longer is withheld and its size is told as the least it is", () => {
    // Two quotes.
    const fits = record(["x".repeat(MAX_CELL_JSON_BYTES - 2)]);
    expect(scanned(fits, 65_535).equals(fits)).toBe(true);
    expect(cellsOf(scanned(record(["x".repeat(BIG - 2)]), 65_535))).toEqual([
      { value: `<value too large: more than ${MAX_CELL_JSON_BYTES} bytes>`, bytes: 44, replaced: "size" },
    ]);
  });

  test("a text the bound replaces only for what JSON adds to it passes, and the client replaces it", () => {
    const message = record(["\n".repeat(MAX_CELL_JSON_BYTES - 10)]);
    expect(scanned(message).equals(message)).toBe(true);
    expect(cellsOf(message)[0].value).toBe(`<value too large: ${2 * (MAX_CELL_JSON_BYTES - 10) + 2} bytes>`);
  });

  test("the bytes of a withheld cell are let go of as they come", () => {
    const large = Buffer.alloc(50_000_000, 1);
    const scan = new RecordScan();
    const head = Buffer.of(0xb1, 0x71, 0x91, 0xd6, 0x02, 0xfa, 0xf0, 0x80);
    expect(head.readUInt32BE(4)).toBe(large.length);
    scan.write(head);
    // One buffer again and again: what the scan kept of it would be in its answer.
    for (let at = 0; at < large.length; at += 1_000_000) scan.write(large.subarray(at, at + 1_000_000));
    const answer = scan.end();
    expect(answer.length).toBeLessThan(40);
    expect(cellsOf(answer)[0].value).toBe("<value too large: more than 100000000 bytes>");
  });

  test.each([
    ["a list", 1, (levels: number) => wrapped(1, levels)],
    ["a map", 1, (levels: number) => wrapped({ a: 1 }, levels - 1)],
    ["bytes", 1, (levels: number) => wrapped(Buffer.of(1), levels - 1)],
    ["a point", 1, (levels: number) => wrapped(new Struct(0x58, [7203, 1.5, 2.5]), levels - 1)],
    ["a date in a list", 1, (levels: number) => wrapped(new Struct(0x44, [1]), levels)],
    ["a node", 2, (levels: number) => wrapped(node({ a: 1 }), levels - 2)],
    ["a relationship", 2, (levels: number) => wrapped(relationship({ a: 1 }), levels - 2)],
    ["a path", 4, (levels: number) => wrapped(path({ a: 1 }), levels - 4)],
    ["a node with a list", 3, (levels: number) => wrapped(node({ a: [1] }), levels - 3)],
  ] as const)("%s at the depth bound passes, one level deeper is replaced", (_, __, at) => {
    const fits = record([at(MAX_CELL_DEPTH), 1]);
    expect(scanned(fits).equals(fits)).toBe(true);
    expect(cellsOf(fits)[0].replaced).toBeUndefined();
    const deeper = record([at(MAX_CELL_DEPTH + 1), 1]);
    expect(cellsOf(deeper)[0].replaced).toBe("depth");
    expect(cellsOf(scanned(deeper))).toEqual(cellsOf(deeper));
  });

  test("a cell both too deep and too large says it is too deep, whichever the scan met first", () => {
    const deep = wrapped(1, 5000);
    const large = "x".repeat(BIG);
    for (const cell of [
      [deep, large],
      [large, deep],
      [large, wrapped(new Struct(0x44, [1]), 60), deep],
    ]) {
      expect(cellsOf(scanned(record([cell, "after"]), 65_535))).toEqual([
        { value: "<value nested too deeply>", bytes: 27, replaced: "depth" },
        { value: "after", bytes: 7 },
      ]);
    }
  });
});

describe("the row bound", () => {
  const text = (bytes: number) => new Raw(pack("x".repeat(bytes)));

  test("a row past what a page holds keeps its first cells and withholds the last of its largest", () => {
    const cells = Array.from({ length: 40 }, () => text(1_000_000));
    const answer = cellsOf(scanned(record([7, ...cells, 8]), 65_535));
    const kept = Math.floor((MAX_ROW_BYTES - 1_000) / 1_000_002);
    expect(answer.map((cell) => cell.replaced)).toEqual([
      undefined,
      ...cells.map((_, index) => (index < kept ? undefined : ("row" as const))),
      undefined,
    ]);
    expect(answer[kept + 1].value).toBe("<value too large: more than 1000001 bytes>");
    expect(answer.reduce((sum, cell) => sum + cell.bytes + 1, 1)).toBeLessThanOrEqual(MAX_ROW_BYTES);
  });

  test("a row of more values than the bound withholds its largest lists", () => {
    const list = new Raw(pack(Array.from({ length: 400_000 }, () => 1)));
    const cells = Array.from({ length: 8 }, () => list);
    const answer = cellsOf(scanned(record(cells), 65_535));
    const kept = Math.floor(MAX_ROW_VALUES / 400_001);
    expect(answer.map((cell) => cell.replaced)).toEqual(
      cells.map((_, index) => (index < kept ? undefined : ("row" as const))),
    );
  });

  test("a row of more small cells than the bound is answered, since withholding one gains nothing", () => {
    const cells = MAX_ROW_VALUES + 10;
    const head = pack(Array.from({ length: 70_000 }, () => null)).subarray(0, 1);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(cells);
    const message = Buffer.concat([Buffer.of(0xb1, 0x71), head, size, Buffer.alloc(cells, 0xc0)]);
    const scan = new RecordScan();
    scan.write(message);
    expect(scan.end().equals(message)).toBe(true);
  });

  test("the same cells are withheld however the record's bytes came", () => {
    const cells = Array.from({ length: 40 }, (_, index) => text(900_000 + 1_000 * (index % 7)));
    const message = record(cells);
    const once = scanned(message);
    for (const part of [100_000, 65_535, 1_000_000]) expect(scanned(message, part).equals(once)).toBe(true);
  });
});

describe("what is no record", () => {
  test("a marker PackStream does not have is refused in the driver's words", () => {
    expect(() => scanned(record([new Raw(Buffer.of(0xc4))]))).toThrow("Unknown packed value with marker c4");
  });

  test("an empty record and one cut before its cells are handed on as they are", () => {
    expect(scanned(record([])).equals(record([]))).toBe(true);
    expect(scanned(Buffer.of(0xb1, 0x71)).equals(Buffer.of(0xb1, 0x71))).toBe(true);
  });
});
