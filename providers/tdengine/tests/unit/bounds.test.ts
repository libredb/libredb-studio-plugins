/** What a message of the server may cost, each measured in a process of its own with a small heap. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { runUnderNode } from "../helpers/child";

const CHILD = join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const UNREADABLE = "connection: TDengine sent a message this package cannot read.";
const TOO_LARGE = "byte-budget-refusal: The server's answer is larger than this call may take.";

test.each([
  ["narrowest", "501 rows", 250],
  ["wide", "501 rows", 350],
  ["unknown", "501 rows", 350],
  ["whole unknown", TOO_LARGE, 200],
  ["whole large", TOO_LARGE, 200],
  ["whole shared", TOO_LARGE, 200],
  ["whole call", "2 answers, then The server's answer is larger than this call may take.", 250],
  ["rows stated", UNREADABLE, 120],
  ["length stated", UNREADABLE, 120],
  ["head of lists", "true", 250],
  ["endless head", "connection: refused", 200],
  ["long statement", "sent,sent", 400],
  ["open quotes", "sent,refused", 300],
  ["open comments", "sent,refused", 300],
])(
  "%s",
  async (name, outcome, most) => {
    const answer = (await runUnderNode(CHILD, [name], { heapMiB: 256, timeoutMs: 20_000 })) as {
      readonly outcome: string;
      readonly mib: number;
    };
    expect(answer.outcome).toBe(outcome);
    expect(answer.mib).toBeLessThan(most);
  },
  30_000,
);
