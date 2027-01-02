/**
 * What a server can make the package hold, each case in a process of its own with a limit on its memory and its time:
 * a length that is stated takes nothing, a list is counted before it is made, and an answer that is too long is
 * refused by its length.
 */
import { expect, test } from "bun:test";
import path from "node:path";
import { scripted } from "../helpers/line";
import { runUnderNode } from "../helpers/node-child";
import { Wire } from "../helpers/nodes";
import { reply, type Script, type Scripted, type Sent } from "../helpers/zookeeper-server";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const MIB = 1_048_576;
const BOUND_MS = 40_000;

async function child(name: string, script: Script = {}): Promise<{ readonly outcome: string; readonly grew: number }> {
  const { port } = await scripted(script);
  return (await runUnderNode(CHILD, [name, String(port)], { heapMiB: 256, timeoutMs: 30_000 })) as never;
}

/** The answer to getChildren: `count` stated, and `sent` names of `letters` bytes each. */
const listing =
  (count: number, sent: number, letters: number) =>
  ({ name, xid }: Sent): Scripted => {
    if (name !== "getChildren") return "usual";
    const each = new Wire().string("n".repeat(letters)).done();
    const all = Buffer.alloc(each.length * sent, each);
    return reply(xid, 0, new Wire().int(count).raw(all).raw(Buffer.alloc(68)).done());
  };

/** `count` children that are said to hold nothing, each with a value of `bytes`. */
const understated = (count: number, bytes: number): Script => {
  const figures = Buffer.alloc(68);
  const data = new Wire().int(bytes).raw(Buffer.alloc(bytes, "a")).raw(figures).done();
  const names = new Wire().int(count);
  for (let at = 0; at < count; at += 1) names.string(String(at).padStart(6, "0"));
  const list = names.raw(figures).done();
  return {
    answers: ({ name, path: asked, xid }) => {
      if (name === "getChildren") return reply(xid, 0, list);
      if (name === "getData") return reply(xid, 0, data);
      return name === "exists" && asked !== "/" ? reply(xid, 0, figures) : "usual";
    },
  };
};

const TOO_MANY = "The node has more than 1,000,000 children. Studio cannot list this many.";
const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
const TOO_LARGE = "The answer is larger than 32 MiB, the most one request may take.";

const cases: readonly (readonly [string, string, Script, string, number])[] = [
  ["answers of 32 MiB that are stated at once and not sent", "stated", {}, "open", 48],
  ["a length of 2 GiB", "tooLong", {}, TOO_LARGE, 32],
  ["95 commands of 1 MiB, one after another", "command", {}, "read", 500],
  ["8,000,000 empty names in 32 MiB", "names", { answers: listing(8_000_000, 8_000_000, 0) }, TOO_MANY, 130],
  ["one name more than 1,000,000", "names", { answers: listing(1_000_001, 1_000_001, 1) }, TOO_MANY, 48],
  ["1,000,000 names", "names", { answers: listing(1_000_000, 1_000_000, 6) }, "1000000", 250],
  ["2 billion names that are stated and not sent", "names", { answers: listing(2_147_483_647, 3, 1) }, TOO_MANY, 48],
  ["900,000 names that are stated and not sent", "names", { answers: listing(900_000, 3, 1) }, NOT_ONE, 48],
  [
    "three lists of 900,000 names",
    "totals",
    { answers: listing(900_000, 900_000, 1) },
    "The answers to this call hold too many values.",
    250,
  ],
  [
    "a value of 100 MiB",
    "data",
    {
      answers: ({ name }) =>
        name === "getData"
          ? new Wire()
              .int(100 * MIB)
              .raw(Buffer.alloc(8 * MIB))
              .done()
          : "usual",
    },
    TOO_LARGE,
    64,
  ],
  [
    "300 values of 250,000 bytes that are said to be empty",
    "level",
    understated(300, 250_000),
    "300 rows, 17 MiB in one part at most",
    250,
  ],
  ["a state of 64 MiB", "state", { state: "x".repeat(64 * MIB) }, "{}", 64],
];

test.each(cases)(
  "%s",
  async (_, name, script, outcome, most) => {
    const { grew, ...told } = await child(name, script);
    expect(told).toEqual({ outcome });
    expect(grew).toBeLessThan(most);
  },
  BOUND_MS,
);
