/**
 * A text in pieces takes the memory of its text and not of its pieces, proven where a failure is bounded.
 *
 * 10,000,000 pieces of two characters take 160 MB and more as they come, whether a list holds them or a string does that
 * each was added to. So the case runs in a Node child under the helper's bound (tests/helpers/node-child.ts). Every line
 * the child reaches, row-parts.test.ts reaches in process too.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import type { textInPieces } from "@libredb/provider-sdk/calls";
import { boundedChild } from "../helpers/node-child";

/** The old space the child may use: the text of 20 MB twice, as it is put together, and little more. */
const HEAP_LIMIT_MIB = 64;

interface ChildDeps {
  readonly textInPieces: typeof textInPieces;
}

/** Runs in the child, from its text: the text of `[1,1,...]`, a piece for each number and for each comma. */
function runCase(deps: ChildDeps, items: string): { readonly length: number; readonly isRight: boolean } {
  const count = Number(items);
  const text = deps.textInPieces();
  for (let item = 0; item < count; item += 1) text.add(item % 2 === 0 ? "1," : "2,");
  const written = text.toString();
  return { length: written.length, isRight: written.startsWith("1,2,1,2,") && written.endsWith("1,2,") };
}

const child = boundedChild({
  label: "text-bounds",
  imports: [{ from: path.join(import.meta.dir, "..", "..", "src", "calls", "index.ts"), names: ["textInPieces"] }],
  runCase,
  heapLimitMiB: HEAP_LIMIT_MIB,
  timeoutMs: 20_000,
});

beforeAll(() => child.build(), 60_000);

afterAll(() => {
  child.remove();
});

describe(`a text in pieces in a Node child under --max-old-space-size=${HEAP_LIMIT_MIB}`, () => {
  test("of 10,000,000 pieces is written", async () => {
    expect(await child.run("10000000")).toEqual({ length: 20_000_000, isRight: true });
  }, 30_000);
});
