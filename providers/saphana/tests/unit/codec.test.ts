/** Packets read and written against the tests' own encoder, cut at every byte and stated larger than they are. */
import { describe, expect, test } from "bun:test";
import {
  ByteReader,
  decodeAnswer,
  decodeFields,
  decodeOptions,
  encodeField,
  encodeRequest,
  MAX_PARTS,
  neededPart,
  optionsPart,
} from "../../src/codec";
import { MalformedError } from "../../src/errors";
import {
  affected,
  columnsPart,
  errorPart,
  fieldList,
  flags,
  ints,
  packetOf,
  readRequest,
  sized,
  TYPE,
} from "../helpers/wire";

const malformed = (work: () => unknown): boolean => {
  try {
    work();
    return false;
  } catch (error) {
    if (error instanceof MalformedError) return true;
    throw error;
  }
};

describe("a request", () => {
  test("is one packet of one segment whose parts end at eight bytes, with its commit and its options", () => {
    const parts = [
      { kind: 3, count: 1, body: Buffer.from("SELECT 1 FROM DUMMY") },
      { kind: 45, count: 1, body: ints(500) },
    ];
    const read = readRequest(encodeRequest({ type: 2, parts, commits: false, options: 8 }, BigInt(5), 3), 1);
    expect(read).toMatchObject({ type: 2, commits: false, options: 8, text: "SELECT 1 FROM DUMMY" });
    expect(read.parts).toEqual(parts);
    const packet = encodeRequest({ type: 77, parts: [] }, BigInt(5), 3);
    expect([packet.readBigInt64LE(0), packet.readInt32LE(8), packet.length, packet[46]]).toEqual([BigInt(5), 3, 56, 1]);
  });

  test("states a length in one, three or five bytes", () => {
    for (const length of [0, 245, 246, 32_767, 32_768, 70_000]) {
      const bytes = Buffer.alloc(length, 7);
      expect(encodeField(bytes)).toEqual(sized(bytes));
      expect(new ByteReader(sized(bytes)).field()).toEqual(bytes);
    }
  });
});

describe("an answer", () => {
  const packet = packetOf({
    sessionId: 9,
    functionCode: 2,
    parts: [affected(4, 5), columnsPart([{ name: "A", type: TYPE.int }]), flags({ 1: true })],
  });

  test("is its parts, its session and what the statement did", () => {
    const answer = decodeAnswer(packet);
    expect(answer).toMatchObject({ failed: false, sessionId: BigInt(9), functionCode: 2 });
    expect(answer.parts.map(({ kind, count }) => [kind, count])).toEqual([
      [12, 2],
      [48, 1],
      [64, 1],
    ]);
    expect(decodeOptions(neededPart(answer, 64)).get(1)).toBe(true);
    expect(decodeAnswer(packetOf({ failed: true, parts: [errorPart({ code: 1, message: "x" })] })).failed).toBe(true);
  });

  test("may leave out the padding behind its last part, and nothing else: it is refused when cut at any other byte", () => {
    const padding = 5;
    for (let end = 0; end < packet.length; end++) {
      expect([end, malformed(() => decodeAnswer(packet.subarray(0, end)))]).toEqual([
        end,
        end < packet.length - padding,
      ]);
    }
  });

  test("is refused when it states two segments, compression, a request, or parts and lengths that are not there", () => {
    const changed = (at: number, write: (bytes: Buffer, at: number) => void): Buffer => {
      const bytes = Buffer.from(packet);
      write(bytes, at);
      return bytes;
    };
    const cases = {
      segments: changed(20, (bytes, at) => bytes.writeInt16LE(2, at)),
      compressed: changed(22, (bytes, at) => bytes.writeUInt8(2, at)),
      request: changed(44, (bytes, at) => bytes.writeUInt8(1, at)),
      "parts below 0": changed(40, (bytes, at) => bytes.writeInt16LE(-1, at)),
      "too many parts": changed(40, (bytes, at) => bytes.writeInt16LE(MAX_PARTS + 1, at)),
      "a part more": changed(40, (bytes, at) => bytes.writeInt16LE(4, at)),
      "a length below 0": changed(64, (bytes, at) => bytes.writeInt32LE(-8, at)),
      "a length past the end": changed(64, (bytes, at) => bytes.writeInt32LE(0x7fffffff, at)),
      "more arguments than bytes": changed(58, (bytes, at) => bytes.writeInt16LE(9, at)),
      "arguments below 0": changed(58, (bytes, at) => bytes.writeInt16LE(-2, at)),
      "arguments below 0 in four bytes": changed(58, (bytes, at) => {
        bytes.writeInt16LE(-1, at);
        bytes.writeInt32LE(-3, at + 2);
      }),
      "bytes behind its last part": Buffer.concat([packet, Buffer.of(0)]),
      "a part that is not counted": changed(40, (bytes, at) => bytes.writeInt16LE(2, at)),
    };
    for (const [name, bytes] of Object.entries(cases)) {
      expect([name, malformed(() => decodeAnswer(bytes))]).toEqual([name, true]);
    }
  });

  test("has 1,024 parts at the most", () => {
    const parts = (count: number) =>
      Array.from({ length: count }, () => ({ kind: 5, count: 0, body: Buffer.alloc(0) }));
    expect(decodeAnswer(packetOf({ parts: parts(1_024) })).parts).toHaveLength(1_024);
    expect(malformed(() => decodeAnswer(packetOf({ parts: parts(1_025) })))).toBe(true);
    const below = packetOf({ parts: [] });
    expect(decodeAnswer(below).parts).toEqual([]);
    below.writeInt16LE(-1, 40);
    expect(malformed(() => decodeAnswer(below))).toBe(true);
  });

  test("is read to the end of its packet, whatever its segment says: a large last part is not in that length", () => {
    const bytes = Buffer.from(packet);
    for (const stated of [0, 24, 1_000_000]) {
      bytes.writeInt32LE(stated, 32);
      expect(decodeAnswer(bytes).parts).toHaveLength(3);
    }
  });

  test("has a count over 32,767 in four bytes", () => {
    const parts = [{ kind: 12, count: 40_000, body: Buffer.alloc(160_000) }];
    expect(decodeAnswer(packetOf({ parts })).parts[0]?.count).toBe(40_000);
  });

  test("without a part it has to have is refused", () => {
    expect(malformed(() => neededPart(decodeAnswer(packet), 5))).toBe(true);
  });
});

test("options are read by their type, bytes left out, and an unknown type refused", () => {
  const read = (body: Buffer, count: number) => [...decodeOptions({ kind: 42, attributes: 0, count, body })];
  const sent = optionsPart(42, { 12: 8, 2: true, 3: "en_US" });
  expect(read(sent.body, sent.count)).toEqual([
    [2, true],
    [3, "en_US"],
    [12, 8],
  ]);
  const double = Buffer.alloc(8);
  double.writeDoubleLE(1.5);
  const others = Buffer.concat([
    Buffer.of(5, 7),
    double,
    Buffer.of(6, 33, 2, 0, 1, 2),
    Buffer.of(7, 4),
    Buffer.alloc(8),
  ]);
  expect(read(others, 3)).toEqual([
    [5, 1.5],
    [7, BigInt(0)],
  ]);
  expect(malformed(() => read(Buffer.of(1, 99, 0), 1))).toBe(true);
});

test("a list of fields takes no NULL and no length that is none", () => {
  expect(decodeFields(fieldList("a", "b")).map(String)).toEqual(["a", "b"]);
  expect(malformed(() => decodeFields(Buffer.of(1, 0, 255)))).toBe(true);
  expect(malformed(() => decodeFields(Buffer.of(1, 0, 250)))).toBe(true);
});
