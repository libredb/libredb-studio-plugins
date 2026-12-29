/**
 * What a hostile answer costs, measured under Node.js in a child process with 256 MiB and 10 s: a length or a count far
 * past the bytes takes no memory, and the largest answer that is read comes in small pieces in one pass.
 */
import { expect, spyOn, test } from "bun:test";
import path from "node:path";
import { MAX_CATALOG_VALUES, ReadBudget } from "../../src/result";
import { collectPacket, MESSAGE_MAX_BYTES } from "../../src/transport";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");

test("lengths and counts past the bytes take no memory, and 32 MiB in pieces of 1 KiB are read at once", async () => {
  expect(await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 10_000 })).toEqual({
    "4 GiB stated": "query HanaError",
    "one byte past the bound": "query HanaError",
    "32 MiB in pieces of 1 KiB": "read 33554344",
    "12 MiB in pieces of one byte": "read 12582912",
    "a scale of 32,767": "connection MalformedError",
    "a scale of 39": "connection MalformedError",
    "a scale below 0": "connection MalformedError",
    "2^31 arguments": "connection MalformedError",
    "32,767 columns": "connection MalformedError",
    "a value of 2 GiB": "connection MalformedError",
    "a length below 0": "connection MalformedError",
  });
}, 20_000);

test("a size the server states is not taken before its bytes came", () => {
  const size = MESSAGE_MAX_BYTES - 32;
  const header = Buffer.alloc(32);
  header.writeUInt32LE(size, 12);
  header.writeUInt32LE(size, 16);
  header.writeInt16LE(1, 20);
  const taken: number[] = [];
  const allocate = Buffer.allocUnsafe.bind(Buffer);
  const spy = spyOn(Buffer, "allocUnsafe").mockImplementation((bytes) => {
    taken.push(bytes);
    return allocate(bytes);
  });
  try {
    const collect = collectPacket(MESSAGE_MAX_BYTES, () => new Error("too large"));
    expect(collect(Buffer.concat([header, Buffer.alloc(1_000)]))).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
  expect(taken.length).toBeGreaterThan(0);
  expect(Math.max(...taken)).toBeLessThan(4_096);
});

test("a row of the tree counts beside its values, since it takes memory of its own", () => {
  const rows = (count: number) => Array.from({ length: count }, () => ["x"]);
  expect(() => new ReadBudget().take(0, rows(MAX_CATALOG_VALUES / 2))).not.toThrow();
  expect(() => new ReadBudget().take(0, rows(MAX_CATALOG_VALUES / 2 + 1))).toThrow("values together");
});
