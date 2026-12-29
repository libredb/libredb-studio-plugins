/** The frames of a connection: whole whatever parts they come in, and a length held to its bound before it has a place. */
import { describe, expect, test } from "bun:test";
import { frameOf, FrameReader } from "../../src/frames";

const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
const MIB = 1_048_576;
const FIRST = Buffer.alloc(37, 1);
const REPLY = Buffer.alloc(20, 2);

function read(chunks: readonly Buffer[]): Buffer[] {
  const frames = new FrameReader();
  return chunks.flatMap((chunk) => [...frames.feed(chunk)]);
}

const stated = (length: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(length);
  return bytes;
};

test("two frames are read in one part, and cut in two at every byte", () => {
  const bytes = Buffer.concat([frameOf(FIRST), frameOf(REPLY)]);
  for (let at = 0; at <= bytes.length; at += 1) {
    expect(read([bytes.subarray(0, at), bytes.subarray(at)])).toEqual([FIRST, REPLY]);
  }
  expect(read(Array.from(bytes, (byte) => Buffer.from([byte])))).toEqual([FIRST, REPLY]);
});

test("a frame does not hold the part it came in", () => {
  const chunk = frameOf(FIRST);
  const [frame] = read([chunk]);
  chunk.fill(9);
  expect(frame).toEqual(FIRST);
});

describe("a length", () => {
  test.each([-1, -2_147_483_648, 0, 15])("of %d is none of a reply or a greeting", (length) => {
    expect(() => read([stated(length)])).toThrow(NOT_ONE);
    expect(() => read([frameOf(FIRST), stated(length)])).toThrow(NOT_ONE);
  });

  test("of the first frame is at most 1 KiB, which no word of another protocol is", () => {
    expect(read([frameOf(Buffer.alloc(1_024))])).toHaveLength(1);
    expect(() => read([stated(1_025)])).toThrow(NOT_ONE);
    for (const said of ["HTTP/1.1 400", "SSH-2.0-", "-ERR", "\x15\x03\x03\x00\x02"]) {
      expect(() => read([Buffer.from(said, "latin1")])).toThrow(NOT_ONE);
    }
  });

  test("of a reply is at most 32 MiB", () => {
    expect(read([frameOf(FIRST), stated(32 * MIB)])).toHaveLength(1);
    for (const length of [32 * MIB + 1, 2_147_483_647]) {
      expect(() => read([frameOf(FIRST), stated(length)])).toThrow(
        "The answer is larger than 32 MiB, the most one request may take.",
      );
    }
  });
});
