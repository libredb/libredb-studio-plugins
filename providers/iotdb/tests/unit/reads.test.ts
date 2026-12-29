/** The package's own statements: read to their end, and bounded in rows, in columns and in bytes over a whole call. */
import { describe, expect, test } from "bun:test";
import { readerOf, readOne } from "../../src/reads";
import type { HeadColumn, Part, Session, StatementAnswer } from "../../src/session";
import { encodeBlock } from "../helpers/wire";

const TEXT: HeadColumn = { name: "a", type: "TEXT", place: 0 };

function reader(answers: Readonly<Record<string, readonly (readonly unknown[])[][]>>, columns = [TEXT]) {
  let left: Part[] = [];
  const session: Session = {
    precision: "ms",
    async statement(sql): Promise<StatementAnswer> {
      const parts = answers[sql];
      if (parts === undefined) return { done: true };
      left = parts.map((rows, at) => ({ blocks: [encodeBlock(columns, rows)], more: at + 1 < parts.length }));
      return { head: { id: BigInt(1), statement: sql, columns, first: left.shift()! } };
    },
    part: async () => left.shift()!,
    end() {},
  };
  return readerOf(session, "ms", 1_000);
}

describe("an answer", () => {
  const read = reader({ two: [[["x"], [null]], [], [["y"]]], none: [[]], float: [[["x"]]] });

  test("is every row of every part, with the names of its columns", async () => {
    expect(await read.whole("two", 3)).toEqual({ columns: ["a"], rows: [["x"], [null], ["y"]] });
    const seen: unknown[] = [];
    await read.each("two", (row, places) => seen.push([row[0], places.get("a")]));
    expect(seen).toEqual([
      ["x", 0],
      [null, 0],
      ["y", 0],
    ]);
    expect([await readOne(read, "float"), await readOne(read, "none")]).toEqual(["x", undefined]);
  });

  test("with more rows than a caller takes is refused, not cut", async () => {
    await expect(read.whole("two", 2)).rejects.toThrow("The server answered more than 2 rows");
  });

  test("without rows where some are due, or with more columns than any has, is no answer", async () => {
    await expect(read.whole("other", 1)).rejects.toThrow("cannot read");
    const wide = Array.from({ length: 65 }, (_, place) => ({ ...TEXT, place }));
    const all = reader({ wide: [[wide.map(() => "x")]] }, wide);
    await expect(all.whole("wide", 1)).rejects.toThrow("cannot read");
  });

  test("shows a float that is no number as null", async () => {
    const floats = reader({ f: [[[Number.NaN], [1]]] }, [{ ...TEXT, type: "DOUBLE" }]);
    expect((await floats.whole("f", 2)).rows).toEqual([[null], [1]]);
  });
});

test("the answers of one call are bounded together", async () => {
  const read = reader({ big: [[["x".repeat(20_000_000)]]] });
  await read.whole("big", 1);
  await expect(read.whole("big", 1)).rejects.toThrow("larger than 64 MiB together");
});
