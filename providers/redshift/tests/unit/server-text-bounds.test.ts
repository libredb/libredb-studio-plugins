/** What a long text of the server costs, measured under Node.js in a child process with 256 MiB of heap and 20 s. */
import { expect, test } from "bun:test";
import path from "node:path";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "server-text-child.ts");
const LEFT_OUT = "(the server's text was left out because it is longer than 64 KiB)";

test("a refusal of any length is read within the memory of a small process, and in less than a second", async () => {
  const printed = await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 20_000 });
  const { sentences, slowest } = printed as { sentences: Record<string, [string, string]>; slowest: number };
  expect(Object.keys(sentences)).toHaveLength(9);
  for (const [name, [long]] of Object.entries(sentences)) expect([name, long]).toEqual([name, LEFT_OUT.slice(0, 40)]);
  expect(slowest).toBeLessThan(1_000);
}, 30_000);
