/**
 * What a hostile message costs, measured in a child process with 256 MiB and 10 s: a length or a count far past the
 * message takes no memory, and a large message that comes in small chunks is read in one pass.
 */
import { expect, test } from "bun:test";
import path from "node:path";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");

test("lengths and counts past the message take no memory, and 32 MiB in chunks of 1 KiB is one pass", async () => {
  const results = (await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 10_000 })) as Record<
    string,
    { outcome: string }
  >;
  expect(Object.fromEntries(Object.entries(results).map(([name, each]) => [name, each.outcome]))).toEqual({
    length: "malformed malformed",
    elements: "malformed malformed",
    structs: "malformed malformed",
    large: "read read",
    many: "read read",
  });
}, 20_000);
