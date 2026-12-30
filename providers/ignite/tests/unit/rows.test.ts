/** The rows of an editor's statement: its pages, its names and what is told beside them. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type PageBound } from "@libredb/provider-sdk/calls";
import { Reader } from "../../src/codec";
import { AnswerError, ConnectionLostError, type IgniteError } from "../../src/errors";
import { classHash } from "../../src/names";
import { readPart } from "../../src/parts";
import { namesOf, partRowsOf, rowsOf } from "../../src/rows";
import type { Session } from "../../src/session";
import { type FakeCell, NODE, part, text, head, i32, i64 } from "../helpers/fake-ignite";

const ALL: PageBound = { unlimited: true };
const numbers = (count: number, from = 0): FakeCell[][] => Array.from({ length: count }, (_, at) => [from + at]);

/** Cuts rows into parts as the server does. */
function partsOf(rows: readonly (readonly FakeCell[])[], size: number): Buffer[] {
  const parts: Buffer[] = [];
  for (let at = 0; at === 0 || at < rows.length; at += size) {
    parts.push(part(rows.slice(at, at + size), at + size < rows.length));
  }
  return parts;
}

interface Given {
  readonly columns?: readonly string[];
  readonly page?: PageBound;
  /** Behind the last part: what a further one is answered with. */
  readonly then?: Error;
  readonly zone?: string | Error;
}

async function open(parts: readonly Buffer[], { columns = ["N"], page = ALL, then, zone = "UTC" }: Given = {}) {
  const [first, ...left] = parts;
  let asked = 0;
  let closed = 0;
  const statements: string[] = [];
  const session: Session = {
    node: NODE,
    async statement(sql) {
      statements.push(sql);
      if (zone instanceof Error) throw zone;
      const answer = new Reader(Buffer.concat([head(["VALUE"]), part([[zone]], false)]));
      answer.skip(12);
      return { cursor: BigInt(2), columns: [answer.words()], part: answer };
    },
    async next() {
      asked += 1;
      const next = left.shift();
      if (next !== undefined) return new Reader(next);
      throw then ?? new Error("no more parts");
    },
    end() {},
  };
  const opened = await rowsOf({
    session,
    answer: { cursor: BigInt(1), columns },
    part: readPart(new Reader(first!), columns.length, partRowsOf(page)),
    page,
    closed: () => (closed += 1),
  });
  return { ...opened, statements, asked: () => asked, closed: () => closed };
}

async function readAll({ source }: Pick<Awaited<ReturnType<typeof open>>, "source">, maxRows = 1_000) {
  const rows: (readonly unknown[])[] = [];
  let pulls = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as the host asks.
    const batch = await source.next({ maxRows, maxBytes: 1_048_576, measure: encodedRowBytes });
    rows.push(...batch.rows);
    pulls += 1;
    ({ done } = batch);
  }
  return { rows, pulls, end: await source.close() };
}
const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "read",
    (error: IgniteError) => `${error.kind}: ${error.message}`,
  );

describe("the rows of one part", () => {
  test("are 128, or as many as the page reaches", () => {
    expect(
      [ALL, { limit: 501, offset: 0 }, { limit: 1, offset: 0 }, { limit: 100, offset: 27 }].map(partRowsOf),
    ).toEqual([128, 128, 1, 127]);
  });
});

describe("a page", () => {
  test.each([
    [1, 0],
    [128, 0],
    [129, 0],
    [300, 0],
    [10, 5],
    [10, 127],
    [10, 295],
    [10, 400],
  ])("of %p rows behind %p is cut from the result", async (limit, offset) => {
    const page = { limit, offset };
    const opened = await open(partsOf(numbers(300), partRowsOf(page)), { page });
    const { rows, end } = await readAll(opened);
    expect(rows).toEqual(numbers(300).slice(offset, offset + limit));
    // The number of all rows is known only where all of them were read.
    expect(end).toEqual(limit === 300 ? { rowCount: 300 } : {});
    expect(opened.closed()).toBe(1);
  });

  test("asks for no part behind its last row", async () => {
    const opened = await open(partsOf(numbers(1_000), 128), { page: { limit: 129, offset: 0 } });
    await readAll(opened);
    expect(opened.asked()).toBe(1);
  });

  test("without a bound reads everything, over parts without a row too", async () => {
    const { rows, end } = await readAll(
      await open([part([], true), part(numbers(2), true), part([], true), part(numbers(1, 2), false)]),
    );
    expect([rows, end]).toEqual([numbers(3), { rowCount: 3 }]);
    expect(await readAll(await open([part([], false)]))).toMatchObject({ rows: [], end: { rowCount: 0 } });
  });
});

test("rows of much text are built a megabyte at a time, though their part is here", async () => {
  const { source } = await open([
    part(
      Array.from({ length: 12 }, () => ["x".repeat(400_000)]),
      false,
    ),
  ]);
  const limit = { maxRows: 1_000, maxBytes: 64 * 1_048_576, measure: encodedRowBytes };
  const sizes: number[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as the host asks.
    const batch = await source.next(limit);
    sizes.push(batch.rows.length);
    ({ done } = batch);
  }
  expect(sizes).toEqual([3, 3, 3, 3]);
});

describe("a column", () => {
  test("that comes twice gets a number, and never the name of another", () => {
    expect(namesOf(["A", "A", "A (2)", "A", "B"])).toEqual(["A", "A (3)", "A (2)", "A (4)", "B"]);
    expect(namesOf(Array.from({ length: 3 }, () => ""))).toEqual(["", " (2)", " (3)"]);
  });

  test("has the type of its first value, and none where there is no value", async () => {
    const { source } = await open([part([[null, "a", null]], true), part([[1, "b", null]], false)], {
      columns: ["A", "B", "C"],
    });
    expect(source.columns).toEqual([{ name: "A" }, { name: "B", type: "VARCHAR" }, { name: "C" }]);
  });
});

describe("a date", () => {
  const moment = Buffer.concat([Buffer.from([33]), i64(0), i32(5)]);

  test("is in the words of the node, whose zone is asked for once and only for a page that has one", async () => {
    const page = { limit: 2, offset: 1 };
    const opened = await open([part([[moment], [1]], true), part([[moment], [moment]], false)], {
      zone: "Europe/Rome",
      page,
    });
    expect((await readAll(opened)).rows).toEqual([[1], ["1970-01-01 01:00:00.000000005"]]);
    expect(opened.statements).toHaveLength(1);
    expect(opened.statements[0]).toEndWith("AND NAME = 'user.timezone'");
    expect((await open([part([[1]], false)])).statements).toEqual([]);
  });

  test("in a form of Java's own is in the words of the node too", async () => {
    const java = [Buffer.from([254]), i32(15), Buffer.from([0x66]), i32(classHash("java.sql.Date")), Buffer.alloc(2)];
    const opened = await open([part([[Buffer.concat([...java, i64(-3_600_000)])]], false)], { zone: "Europe/Rome" });
    expect((await readAll(opened)).rows).toEqual([["1970-01-01"]]);
  });

  test("is in UTC, with a word on it, where the node names no zone or refuses to", async () => {
    const UTC = "The server names no time zone this package knows, so dates and times are shown in UTC.";
    for (const zone of ["Mars/Olympus", new AnswerError("permission", "no", "1")]) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const opened = await open([part([[moment]], false)], { zone });
      expect(opened.notices).toEqual([UTC]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await readAll(opened)).rows).toEqual([["1970-01-01 00:00:00.000000005"]]);
    }
    expect(await failure(open([part([[moment]], false)], { zone: new ConnectionLostError() }))).toStartWith(
      "connection",
    );
  });
});

describe("a value that is shown as text", () => {
  const nan = Buffer.alloc(9, 6);
  nan.writeDoubleLE(Number.NaN, 1);

  test("is told at once, and at the end where a later part has it", async () => {
    const word = (name: string): string => `${name} holds NaN or an infinity, shown as text.`;
    const opened = await open([part([[nan, 1]], true), part([[nan, nan]], false)], { columns: ["A", "B\u202e"] });
    expect(opened.notices).toEqual([word("A")]);
    const { rows, end } = await readAll(opened);
    expect(rows).toEqual([
      ["NaN", 1],
      ["NaN", "NaN"],
    ]);
    expect(end?.warnings).toEqual([{ message: word("B\\u202e") }]);
  });

  test("is the name of a Java class", async () => {
    const java = Buffer.concat([Buffer.from([254]), i32(5), Buffer.from([0x1c]), i32(classHash("java.lang.Long"))]);
    expect((await readAll(await open([part([[java]], false)]))).rows).toEqual([["java.lang.Long"]]);
  });
});

describe("a result that does not come to its end", () => {
  test("says that the rows are not all, or why the server gave it up", async () => {
    const parts = [part(numbers(1), true)];
    expect(await failure(open(parts, { then: new ConnectionLostError() }).then(readAll))).toBe(
      "connection: The connection broke off before the result's end, so the rows shown are not all.",
    );
    expect(await failure(open(parts, { then: new AnswerError("query", "closed", "1011") }).then(readAll))).toBe(
      "query: closed",
    );
  });

  test("shows the rows in front of a value nobody knows, then names it", async () => {
    const { source } = await open([Buffer.concat([i32(2), text("a"), Buffer.from([200, 1])])]);
    const limit = { maxRows: 1_000, maxBytes: 1_000, measure: encodedRowBytes };
    expect(await source.next(limit)).toMatchObject({ rows: [["a"]], done: false });
    expect(await failure(source.next(limit))).toStartWith("query: The result holds a value of type code 200");
  });

  test("is ended where parts without a row go on", async () => {
    const endless = Array.from({ length: 200 }, () => part([], true));
    expect(await failure(open(endless))).toBe(
      "connection: The server answers one part after another without a row, so the reading was ended.",
    );
  });
});
