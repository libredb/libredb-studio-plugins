/** Bytes come out as they went in, whatever pieces they came in, and tiny pieces do not stay pieces. */
import { expect, spyOn, test } from "bun:test";
import { ByteQueue } from "../../src/byte-queue";

test.each([1, 2, 7, 1_000, 70_000])("pieces of %i bytes come out whole, in takes of any size", (size) => {
  const sent = Buffer.from(Array.from({ length: 200_000 }, (_, at) => (at * 7) % 251));
  const queue = new ByteQueue();
  for (let at = 0; at < sent.length; at += size) queue.push(sent.subarray(at, at + size));
  queue.push(Buffer.alloc(0));
  expect(queue.length).toBe(sent.length);
  const taken: Buffer[] = [];
  for (const count of [0, 1, 3, 65_536, 100_000]) {
    const seen = Buffer.from(queue.peek(count));
    const got = queue.take(count);
    expect(got.equals(seen)).toBe(true);
    taken.push(got);
  }
  taken.push(queue.take(queue.length));
  expect(Buffer.concat(taken).equals(sent)).toBe(true);
  expect(queue.length).toBe(0);
  expect(queue.peek(0)).toHaveLength(0);
});

test("a message that came byte by byte is held in a few pieces", () => {
  const queue = new ByteQueue();
  for (let at = 0; at < 50_000; at += 1) queue.push(Buffer.from([at % 251]));
  const joined = spyOn(Buffer, "concat");
  try {
    queue.take(50_000);
    expect(joined.mock.calls.map(([pieces]) => pieces.length < 40)).toEqual([true]);
  } finally {
    joined.mockRestore();
  }
});
