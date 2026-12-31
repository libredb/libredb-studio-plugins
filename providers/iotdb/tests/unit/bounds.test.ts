/** What a message of the server and a text of the editor may cost, each measured in a process of its own. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { runUnderNode } from "../helpers/child";

const CHILD = join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const TOO_LARGE =
  "byte-budget-refusal: The server's answers are larger than 64 MiB together, the most one call may take.";
const WIDE_ROW =
  "byte-budget-refusal: One row of this result is larger than 64 MiB, the most this package reads of one. Name fewer columns.";
const UNREADABLE = "connection: The server sent a message this package cannot read.";

test.each([
  ["nulls of one column", "501 rows", 150],
  ["nulls of many columns", "501 rows", 300],
  ["shared of many columns", "501 rows", 300],
  ["shared and long", "501 rows", 150],
  ["one long text many times", WIDE_ROW, 150],
  ["one text many times", "1 rows", 150],
  ["one list many times", "1 rows", 150],
  ["many lists", UNREADABLE, 200],
  ["whole and many times", WIDE_ROW, 150],
  ["whole and shared", TOO_LARGE, 150],
  ["whole and small", "1000000 rows", 300],
  ["each and shared", TOO_LARGE, 150],
  ["a frame as it comes", "67108864 bytes", 250],
  ["a frame that states more", "connection: too large", 150],
  ["a frame that states less than nothing", "connection: unreadable", 150],
  ["empty texts", "16776960 texts", 250],
  ["deep", UNREADABLE, 300],
  ["long statement", "sent sent, sent sent", 250],
  ["calls", "sent refused, sent refused", 300],
  ["words", "sent sent, sent sent", 300],
  ["signs", "sent sent, sent sent", 250],
  ["names", "sent sent, sent sent", 250],
  ["open comments", "sent refused, sent refused", 250],
  ["comments", "sent sent, sent sent", 250],
  ["statement too long", "refused refused, refused refused", 150],
])(
  "%s",
  async (name, outcome, most) => {
    const answer = (await runUnderNode(CHILD, [name], { heapMiB: 256, timeoutMs: 10_000 })) as {
      readonly outcome: string;
      readonly mib: number;
      readonly ms: number;
    };
    expect(answer.outcome).toBe(outcome);
    expect(answer.mib).toBeLessThan(most);
    expect(answer.ms).toBeLessThan(3_000);
  },
  15_000,
);
