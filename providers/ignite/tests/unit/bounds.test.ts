/** What a message of the server and a text of the editor may cost, each measured in a process of its own. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { runUnderNode } from "../helpers/child";

const CHILD = join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const UNREADABLE = "connection: Ignite sent a message this package cannot read.";
const TOO_LARGE = "byte-budget-refusal: The server's answer is larger than this call may take.";

test.each([
  ["rows stated", UNREADABLE, 120],
  ["elements stated", UNREADABLE, 120],
  ["length stated", "query: One part of the result has 2,048 MB, more than the 64 MB", 250],
  ["endless answer", UNREADABLE, 250],
  ["ten thousand columns", "501 rows", 350],
  ["long rows", "501 rows", 400],
  ["whole narrow", TOO_LARGE, 200],
  ["values in values", "1 rows", 250],
  ["long refusal", "The server refused it.", 400],
  ["open brackets", "sent,sent", 300],
  ["open quotes", "sent,sent", 200],
  ["open comments", "sent,refused", 300],
  ["double quotes", "sent,sent", 250],
  ["column lists", "sent,refused", 400],
  ["with lists", "sent,refused", 400],
  ["with brackets", "sent,refused", 400],
])("%s", async (name, outcome, most) => {
  const answer = (await runUnderNode(CHILD, [name], { heapMiB: 256, timeoutMs: 4_000 })) as {
    readonly outcome: string;
    readonly mib: number;
  };
  expect(answer.outcome).toStartWith(outcome);
  expect(answer.mib).toBeLessThan(most);
});
