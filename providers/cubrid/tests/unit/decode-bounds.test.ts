/** What the largest text and the largest plan of an answer cost, measured under Node.js in a child process. */
import { expect, test } from "bun:test";
import path from "node:path";
import { PLAN_MAX_BYTES } from "../../src/plan";
import { ANSWER_MAX_BYTES } from "../../src/transport";
import { runUnderNode } from "../helpers/node-child";

test("32 MiB of text in each encoding, and a plan of 32 MiB, are read with 256 MiB", async () => {
  const child = path.join(import.meta.dir, "..", "helpers", "decode-child.ts");
  const lengths = (await runUnderNode(child, [], { heapMiB: 256, timeoutMs: 20_000 })) as Record<string, number>;
  expect(lengths["iso-8859-1"]).toBe(ANSWER_MAX_BYTES);
  expect(lengths["euc-kr"]).toBe(ANSWER_MAX_BYTES - 1);
  const plans = Object.entries(lengths).filter(([name]) => name.startsWith("plan"));
  expect(plans).toHaveLength(3);
  for (const [, length] of plans) {
    expect(length).toBeGreaterThan(900_000);
    expect(length).toBeLessThan(PLAN_MAX_BYTES + 100);
  }
}, 30_000);
