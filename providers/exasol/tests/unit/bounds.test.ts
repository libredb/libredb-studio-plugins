/** What a message of the server or a text of the editor may cost, each in a process of its own with a small memory. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runIn } from "../helpers/child";

const CHILD = join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const HEAP_MIB = 512;

describe.each(["node", "bun"] as const)("under %s", (runtime) => {
  test.each([
    ["wide rows", "78 rows"],
    ["escaped rows", "39 rows"],
    ["narrow rows", "501 rows"],
    ["short texts", "501 rows"],
    ["nulls", "501 rows"],
    ["own nulls", "byte-budget-refusal: The server's answer is larger than this call may take."],
    ["deep lists", "connection: Exasol sent a message this package cannot read."],
    ["endless", "connection: too large"],
    ["endless head", "connection: refused"],
    ["long statement", "sent,sent"],
    ["open quotes", "sent,refused"],
    ["open comments", "sent,refused"],
  ])(
    "%s",
    async (name, outcome) => {
      const answer = (await runIn(runtime, CHILD, [name], { heapMiB: HEAP_MIB, timeoutMs: 20_000 })) as {
        readonly outcome: string;
        readonly mib: number;
      };
      expect(answer.outcome).toBe(outcome);
      expect(answer.mib).toBeLessThan(HEAP_MIB);
    },
    30_000,
  );
});
