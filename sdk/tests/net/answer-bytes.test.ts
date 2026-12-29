/** The bytes of an answer read whole: what is kept, how many blocks small parts take and what is handed out. */
import { describe, expect, spyOn, test } from "bun:test";
import { answerBytes } from "../../src/net/answer-bytes";

const BLOCK_BYTES = 16 * 1024;

/** What `parts` are kept as, and the size of each block taken for them. */
function kept(parts: readonly Buffer[]): { bytes: Buffer; blocks: number[] } {
  const allocate = spyOn(Buffer, "allocUnsafe");
  try {
    const held = answerBytes();
    for (const part of parts) held.add(part);
    // Read before bytes(), whose Buffer.concat may allocate through the same function.
    const blocks = allocate.mock.calls.map(([size]) => size);
    return { bytes: held.bytes(), blocks };
  } finally {
    allocate.mockRestore();
  }
}

/** `count` parts of `size` bytes, each byte telling its place. */
function numbered(count: number, size: number): Buffer[] {
  return Array.from({ length: count }, (_, part) =>
    Buffer.from(Array.from({ length: size }, (_, at) => (part * size + at) % 251)),
  );
}

describe("the bytes of an answer", () => {
  test("no part, and empty ones alone, are an empty answer that takes no block", () => {
    for (const parts of [[], [Buffer.alloc(0), Buffer.alloc(0)]]) {
      expect(kept(parts)).toEqual({ bytes: Buffer.alloc(0), blocks: [] });
    }
  });

  test.each([1, 7, 1023, 1024, 1025, 40_000])("parts of %d bytes are kept in the order they came", (size) => {
    const parts = numbered(Math.ceil(50_000 / size), size);
    expect(kept(parts).bytes.equals(Buffer.concat(parts))).toBe(true);
  });

  test("small parts fill a block to its last byte before the next is taken", () => {
    const one = numbered(BLOCK_BYTES * 2 + 1, 1);
    expect(kept(one.slice(0, BLOCK_BYTES)).blocks).toEqual([BLOCK_BYTES]);
    expect(kept(one.slice(0, BLOCK_BYTES + 1)).blocks).toEqual([BLOCK_BYTES, BLOCK_BYTES]);
    const { bytes, blocks } = kept(one);
    expect(blocks).toEqual([BLOCK_BYTES, BLOCK_BYTES, BLOCK_BYTES]);
    expect(bytes.equals(Buffer.concat(one))).toBe(true);
  });

  test("small parts between large ones share a block, and none of them moves", () => {
    const parts = numbered(200, 1).flatMap((small, index) => [small, Buffer.alloc(1024, index), Buffer.alloc(0)]);
    const { bytes, blocks } = kept(parts);
    expect(blocks).toEqual([BLOCK_BYTES]);
    expect(bytes.equals(Buffer.concat(parts))).toBe(true);
  });

  test("a character cut between two parts comes out whole", () => {
    const text = "a\u20ac\u{1f600}b";
    const bytes = Buffer.from(text);
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      expect(kept([bytes.subarray(0, cut), bytes.subarray(cut)]).bytes.toString("utf8")).toBe(text);
    }
  });

  test("what was handed out is not written by a later part, and holds no room for more", () => {
    const parts = numbered(20_000, 1);
    const held = answerBytes();
    for (const part of parts) held.add(part);
    const first = held.bytes();
    const copy = Buffer.from(first);
    held.add(Buffer.from("zz"));
    expect(held.bytes().equals(Buffer.concat([...parts, Buffer.from("zz")]))).toBe(true);
    expect(first.equals(copy)).toBe(true);
    expect(first.buffer.byteLength).toBe(20_000);
  });

  test.each([1, 1024])("one part of %d bytes alone is handed out as a copy", (size) => {
    const part = Buffer.alloc(size, "a");
    const held = answerBytes();
    held.add(part);
    const first = held.bytes();
    part.fill("z");
    expect(first.equals(Buffer.alloc(size, "a"))).toBe(true);
    // A small part was copied into a block already, so a view of that block shows only when it is written to.
    const second = held.bytes();
    first.fill("y");
    expect(second.equals(held.bytes())).toBe(true);
    expect(held.bytes().includes("y")).toBe(false);
  });
});
