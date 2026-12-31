/** The package's own statements, read whole, and what keeps an answer from growing. */
import { describe, expect, test } from "bun:test";
import { Reader } from "../../src/codec";
import { readerOf, readOne } from "../../src/reads";
import type { Session } from "../../src/session";
import { type FakeCell, NODE, part } from "../helpers/fake-ignite";

/** A session that answers each statement with `parts`, from the first on. */
function sessionOf(columns: readonly string[], parts: readonly Buffer[]): Session & { readonly asked: number[] } {
  let left: Buffer[] = [];
  const asked: number[] = [];
  const next = async (): Promise<Reader> => new Reader(left.shift() ?? part([], true));
  return {
    node: NODE,
    asked,
    async statement(_, { partRows }) {
      asked.push(partRows);
      left = [...parts];
      return { cursor: BigInt(1), columns, part: await next() };
    },
    next,
    end() {},
  };
}
const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "read",
    (error: { kind: string; message: string }) => `${error.kind}: ${error.message}`,
  );
const numbers = (from: number, count: number): FakeCell[][] => Array.from({ length: count }, (_, at) => [from + at]);

test("every part is read to the end, and no more rows are asked for at once than there may be", async () => {
  const session = sessionOf(["N"], [part(numbers(0, 2), true), part([], true), part(numbers(2, 1), false)]);
  expect(await readerOf(session)("A", 3)).toEqual({ columns: ["N"], rows: [[0], [1], [2]] });
  await readerOf(session)("A", 5_000);
  expect(session.asked).toEqual([3, 1_024]);
  expect(await readOne(readerOf(sessionOf(["N"], [part([[5]], false)])), "A")).toBe(5);
  expect(await readOne(readerOf(sessionOf(["N"], [part([], false)])), "A")).toBeUndefined();
});

describe("an answer is refused", () => {
  const UNREADABLE = "connection: Ignite sent a message this package cannot read.";
  const TOO_LARGE = "byte-budget-refusal: The server's answer is larger than this call may take.";
  const large = part([["x".repeat(6 * 1_048_576)]], true);

  test("with more rows than there may be, and with parts without end", async () => {
    expect(await failure(readerOf(sessionOf(["N"], [part(numbers(0, 1), true), part([[1]], false)]))("A", 1))).toBe(
      UNREADABLE,
    );
    expect(await failure(readerOf(sessionOf(["N"], []))("A", 1))).toBe(UNREADABLE);
  });

  test("past 16 MB, and past 32 MB of one call", async () => {
    expect(await failure(readerOf(sessionOf(["N"], [large, large, large]))("A", 9))).toBe(TOO_LARGE);
    const read = readerOf(sessionOf(["N"], [large, part([["x".repeat(6 * 1_048_576)]], false)]));
    await read("A", 9);
    await read("A", 9);
    expect(await failure(read("A", 9))).toBe(TOO_LARGE);
    // A cell takes its place in memory, however little the server sent for it.
    const empty = part(
      Array.from({ length: 1_024 }, () => Array.from({ length: 1_000 }, () => null)),
      true,
    );
    const columns = Array.from({ length: 1_000 }, () => "N");
    expect(await failure(readerOf(sessionOf(columns, [empty, empty, empty]))("A", 9_000))).toBe(TOO_LARGE);
  });

  test("past 16 MB once its values are written out, before it is all in memory", async () => {
    // A decimal of 10 bytes with 1,000 places.
    const decimal = Buffer.from([30, 232, 3, 0, 0, 1, 0, 0, 0, 1]);
    const columns = Array.from({ length: 200 }, () => "N");
    const rows = (count: number) => Array.from({ length: count }, () => columns.map(() => decimal));
    expect((await readerOf(sessionOf(columns, [part(rows(50), false)]))("A", 1_024)).rows).toHaveLength(50);
    expect(await failure(readerOf(sessionOf(columns, [part(rows(100), false)]))("A", 1_024))).toBe(TOO_LARGE);
  });

  test("with a value nobody knows", async () => {
    const session = sessionOf(["N"], [Buffer.from([1, 0, 0, 0, 200, 0])]);
    expect(await failure(readerOf(session)("A", 1))).toStartWith("query: The result holds a value of type code 200");
  });
});
