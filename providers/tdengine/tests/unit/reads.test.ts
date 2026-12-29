/** The package's own statements: how much one may answer, and that none is read for ever. */
import { expect, test } from "bun:test";
import { readerOf } from "../../src/reads";
import type { Session } from "../../src/session";
import { encodeBlock } from "../helpers/blocks";

const HEAD = { id: BigInt(1), columns: [{ name: "c", type: 4, precision: 0, scale: 0 }] };

/** A session whose one statement answers `blocks`, one after another. */
function answering(blocks: Iterator<Buffer | undefined>): Session {
  return {
    version: "3.4.4.2",
    statement: () => Promise.resolve({ head: HEAD }),
    block: () => Promise.resolve(blocks.next().value ?? undefined),
    end() {},
  };
}

const block = (...cells: readonly number[]): Buffer =>
  encodeBlock(
    HEAD.columns,
    cells.map((cell) => [cell]),
  );

test("as many rows as were asked for are answered, and one more is a broken answer", async () => {
  const rows = () => [block(1), block(2, 3)].values();
  expect((await readerOf(answering(rows()))("SELECT", 3)).rows).toEqual([[1], [2], [3]]);
  await expect(readerOf(answering(rows()))("SELECT", 2)).rejects.toThrow("cannot read");
});

test("an answer of blocks without a row ends after 100 of them", async () => {
  let asked = 0;
  const empties = (function* () {
    for (; asked < 1_000; asked += 1) yield block();
  })();
  await expect(readerOf(answering(empties))("SELECT", 1)).rejects.toThrow("cannot read");
  expect(asked).toBe(99);
});
