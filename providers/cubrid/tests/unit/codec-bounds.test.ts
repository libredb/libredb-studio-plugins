/**
 * What an answer that states more than it holds costs, measured under Node.js in a child process with 256 MiB and
 * 10 s: a length or a count far past the bytes takes no memory, and the largest answer that is read comes in small
 * pieces in one pass.
 */
import { expect, spyOn, test } from "bun:test";
import path from "node:path";
import { ANSWER_MAX_BYTES, collectAnswer } from "../../src/transport";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const MALFORMED = "connection MalformedError";

test("lengths and counts past the bytes take no memory, and 32 MiB in pieces of 1 KiB are read at once", async () => {
  const printed = await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 10_000 });
  const { outcomes, refusals, slowest } = printed as {
    outcomes: Record<string, string>;
    refusals: [string, boolean][];
    slowest: number;
  };
  expect(outcomes).toEqual({
    "4 GiB stated": MALFORMED,
    "one byte past the bound": "query CubridError",
    "no byte stated": MALFORMED,
    "32 MiB in pieces of 1 KiB": `read ${ANSWER_MAX_BYTES - 4}`,
    "12 MiB in pieces of one byte": "read 12582912",
    "2^31 columns": MALFORMED,
    "2 columns where one is": MALFORMED,
    "columns below 0": MALFORMED,
    "a name of 2 GiB": MALFORMED,
    "a name below 0": MALFORMED,
    "2^31 rows": MALFORMED,
    "rows below 0": MALFORMED,
    "a cell of 2 GiB": MALFORMED,
    "a cell below -1": MALFORMED,
    "2^31 statements": MALFORMED,
    "a collection of 2^31 elements": MALFORMED,
    "a collection below 0": MALFORMED,
    "an element of 2 GiB": MALFORMED,
    "rows without columns": MALFORMED,
    // 250,000 elements of one answer are made values, and the rest stays text.
    "120 collections of 65,536": "3 read, 117 told",
    "one collection of 250,001": "0 read, 1 told",
  });
  expect(refusals).toHaveLength(9);
  for (const refusal of refusals) expect(refusal).toEqual(["(the server's text was left out because  bounded", true]);
  expect(slowest).toBeLessThan(1_000);
}, 20_000);

test("a size the server states is not taken before its bytes came", () => {
  const header = Buffer.alloc(8);
  header.writeInt32BE(ANSWER_MAX_BYTES);
  const taken: number[] = [];
  const allocate = Buffer.allocUnsafe.bind(Buffer);
  const spy = spyOn(Buffer, "allocUnsafe").mockImplementation((bytes) => {
    taken.push(bytes);
    return allocate(bytes);
  });
  try {
    const collect = collectAnswer({ maxBytes: ANSWER_MAX_BYTES, tooLarge: () => new Error("too large") });
    expect(collect(Buffer.concat([header, Buffer.alloc(1_000)]))).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
  expect(taken.length).toBeGreaterThan(0);
  expect(Math.max(...taken)).toBeLessThan(4_096);
});
