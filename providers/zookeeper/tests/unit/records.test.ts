/** The basic types: what is written is read back, and no length of the other side is believed. */
import { describe, expect, test } from "bun:test";
import { RecordReader, RecordWriter } from "../../src/records";

const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
const written = (write: (to: RecordWriter) => RecordWriter): RecordReader =>
  new RecordReader(write(new RecordWriter()).done());

test("what is written is read back", () => {
  const entries = [{ permissions: 31, scheme: "world", id: "anyone" }];
  const from = written((to) =>
    to
      .int32(-5)
      .int64(1_099_511_627_775)
      .flag(true)
      .flag(false)
      .bytes(null)
      .bytes(Buffer.alloc(0))
      .text("\u00fc\u0416")
      .accessList(entries),
  );
  expect([from.int32(), from.int64(), from.flag(), from.flag()]).toEqual([-5, BigInt(1_099_511_627_775), true, false]);
  expect([from.bytes(), from.bytes()?.length, from.text()]).toEqual([null, 0, "\u00fc\u0416"]);
  expect(from.accessList()).toEqual(entries);
  from.end();
});

test("numbers are big endian and signed", () => {
  expect(new RecordWriter().int32(258).int64(-2).done().toString("hex")).toBe("00000102fffffffffffffffe");
});

test("a node's figures are read in the order of the protocol", () => {
  const to = new RecordWriter();
  for (const each of [1, 2, 3, 4]) to.int64(each);
  for (const each of [5, 6, 7]) to.int32(each);
  to.int64(8).int32(9).int32(10).int64(11);
  expect(new RecordReader(to.done()).stat()).toEqual({
    czxid: BigInt(1),
    mzxid: BigInt(2),
    ctime: BigInt(3),
    mtime: BigInt(4),
    version: 5,
    cversion: 6,
    aversion: 7,
    ephemeralOwner: BigInt(8),
    dataLength: 9,
    numChildren: 10,
    pzxid: BigInt(11),
  });
});

describe("a length of the other side", () => {
  const lengths = [-2, -2_147_483_648, 1, 2_147_483_647];

  test.each(lengths)("%d with nothing behind it is refused, of bytes, a text and a list", (length) => {
    const record = new RecordWriter().int32(length).done();
    const reads: ((from: RecordReader) => unknown)[] = [
      (from) => from.bytes(),
      (from) => from.text(),
      (from) => from.accessList(),
      (from) => from.identities(),
    ];
    for (const read of reads) expect(() => read(new RecordReader(record))).toThrow(NOT_ONE);
    if (length < 1_000_000) expect(() => new RecordReader(record).names()).toThrow(NOT_ONE);
  });

  test("a record that ends inside of a value is refused", () => {
    for (const read of [
      (from: RecordReader) => from.int32(),
      (from: RecordReader) => from.int64(),
      (from: RecordReader) => from.stat(),
      (from: RecordReader) => from.bytes(),
    ]) {
      expect(() => read(new RecordReader(Buffer.from([0, 0, 0])))).toThrow(NOT_ONE);
    }
    expect(() => new RecordReader(Buffer.alloc(0)).flag()).toThrow(NOT_ONE);
  });

  test("a list needs its fewest bytes for each entry it states", () => {
    const names = (count: number, bytes: number) =>
      new RecordReader(Buffer.concat([new RecordWriter().int32(count).done(), Buffer.alloc(bytes)]));
    expect(names(3, 12).names()).toEqual(["", "", ""]);
    expect(() => names(3, 11).names()).toThrow(NOT_ONE);
    expect(names(1, 12).accessList()).toEqual([{ permissions: 0, scheme: "", id: "" }]);
    expect(() => names(1, 11).accessList()).toThrow(NOT_ONE);
    expect(names(1, 8).identities()).toEqual([{ scheme: "", id: "" }]);
    expect(() => names(1, 7).identities()).toThrow(NOT_ONE);
    expect(names(10_000, 120_000).accessList()).toHaveLength(10_000);
    expect(() => names(10_001, 120_012).accessList()).toThrow(NOT_ONE);
    expect(() => names(1_000_001, 4_000_004).names()).toThrow(
      "The node has more than 1,000,000 children. Studio cannot list this many.",
    );
  });

  test("a list is counted before it is made", () => {
    const record = Buffer.concat([new RecordWriter().int32(3).done(), Buffer.alloc(12)]);
    const refusing = new RecordReader(record, (values) => {
      throw new Error(`${values} are too many`);
    });
    expect(() => refusing.names()).toThrow("3 are too many");
  });

  test("a list that is longer than its record is refused before it is counted", () => {
    const counts: number[] = [];
    const reader = new RecordReader(new RecordWriter().int32(900_000).int32(0).done(), (values) => counts.push(values));
    expect(() => reader.names()).toThrow(NOT_ONE);
    expect(counts).toEqual([]);
  });
});

test("no text and no list are no text, and a list without entries", () => {
  const none = new RecordWriter().int32(-1).done();
  expect(() => new RecordReader(none).text()).toThrow(NOT_ONE);
  expect(new RecordReader(none).names()).toEqual([]);
});

test("bytes left behind a record are refused", () => {
  const from = new RecordReader(Buffer.alloc(5));
  from.int32();
  expect(() => from.end()).toThrow(NOT_ONE);
});
