/** The rows of an answer, read in parts: whatever the parts are, the rows are the same, and an answer cut short is none. */
import { describe, expect, test } from "bun:test";
import { AnswerRows } from "../../src/rows";
import { done, table } from "../helpers/fake-server";

const jsonOf = ({ body }: { body?: unknown }): string => JSON.stringify(body);

/** The rows of `parts`, as a run reads them. */
function reading(...parts: readonly (string | Buffer)[]) {
  const left = parts.map((part) => Buffer.from(part));
  const calls = { closed: 0, listed: 0 };
  const answer = { read: async () => left.shift() ?? null, close: () => void (calls.closed += 1) };
  const rows = new AnswerRows(answer);
  const all = async (): Promise<(readonly unknown[])[]> => {
    await rows.begin(() => void (calls.listed += 1));
    const found: (readonly unknown[])[] = [];
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      const batch = await rows.next();
      found.push(...batch.rows);
      if (batch.done) return found;
    }
  };
  return { rows, calls, all };
}

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("nothing was refused");
    },
    (error: unknown) => error as Error,
  );

const ROWS = [
  [1, 'é]}"\\ü \u{1f600}'],
  [9_007_199_254_740_991, null],
  [-3, ""],
];
const WHOLE = jsonOf(table(["a bigint", "b text"], ROWS));

describe("an answer", () => {
  test("gives the same rows cut at any byte", async () => {
    const bytes = Buffer.from(WHOLE);
    for (let at = 1; at < bytes.length; at += 1) {
      const { rows, calls, all } = reading(bytes.subarray(0, at), bytes.subarray(at));
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other, so a failure names its place.
      expect([at, await all()]).toEqual([at, ROWS]);
      expect([rows.rowCount, rows.affected, calls.listed]).toEqual([3, 3, 1]);
    }
    expect(await reading(...Array.from(bytes, (byte) => Buffer.from([byte]))).all()).toEqual(ROWS);
  });

  test("without rows has its columns", async () => {
    const { rows, calls, all } = reading(jsonOf(table(["a bigint"])));
    expect(await all()).toEqual([]);
    expect([rows.columns, rows.rowCount, calls.listed]).toEqual([[{ name: "a", type: 10 }], 0, 1]);
  });

  test("of a statement without a result has no row, and what it changed", async () => {
    const { rows, calls, all } = reading(jsonOf(done(7)));
    expect(await all()).toEqual([]);
    expect([rows.columns, rows.affected, rows.rowCount, calls.listed]).toEqual([[], 7, 0, 0]);
  });

  test("keeps the digits of a numeric, and a document too deep as its text", async () => {
    const deep = `${"[".repeat(400)}${"]".repeat(400)}`;
    const text = `{"cols":["a","b","c"],"col_types":[22,12,12],"rows":[[1.10,${deep},{"n":1.10}]],"rowcount":1}`;
    const { rows, all } = reading(text);
    expect(await all()).toEqual([["1.10", deep, { n: 1.1 }]]);
    expect([...rows.textPlaces]).toEqual([1]);
  });

  test("closes its connection once it is closed", async () => {
    const { rows, calls } = reading(WHOLE);
    await rows.begin(() => undefined);
    rows.close();
    expect(calls.closed).toBe(1);
    expect((await rows.next()).rows).toEqual([]);
  });
});

describe("an answer that is none", () => {
  const BROKEN = "The answer broke off before its end, so the rows shown are not all.";
  const OTHER = "The answer is not one of CrateDB. Check Host and Port.";

  test("cut at any byte is never taken for a whole one", async () => {
    const bytes = Buffer.from(WHOLE);
    for (let at = 0; at < bytes.length; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { message } = await failure(reading(bytes.subarray(0, at)).all());
      expect([at, [BROKEN, OTHER].includes(message)]).toEqual([at, true]);
      // Once rows were shown, the user is told that more were to come.
      if (at > bytes.indexOf('"rows":[[1,') + 30) expect([at, message]).toEqual([at, BROKEN]);
    }
  });

  test.each([
    ["no JSON", "<html></html>"],
    ["nothing", ""],
    ["another object", '{"ok":true}'],
    ["a list", "[]"],
    ["rows before the columns", '{"rows":[[1]],"cols":["a"],"col_types":[9],"rowcount":1}'],
    ["fewer types than columns", '{"cols":["a","b"],"col_types":[9],"rows":[[1,2]],"rowcount":1}'],
    ["a column without a name", '{"cols":[1],"col_types":[9],"rows":[[1]],"rowcount":1}'],
    ["a row that is too short", '{"cols":["a","b"],"col_types":[9,9],"rows":[[1]],"rowcount":1}'],
    ["a row that is none", '{"cols":["a"],"col_types":[9],"rows":[1],"rowcount":1}'],
  ])("%s", async (_what, text) => {
    expect((await failure(reading(text).all())).message).toBe(OTHER);
  });

  test("one without the number of its rows broke off", async () => {
    const text = '{"cols":["a"],"col_types":[9],"rows":[[1]]}';
    expect((await failure(reading(text).all())).message).toBe(BROKEN);
  });
});

describe("a bound", () => {
  const MIB = 1_048_576;
  const head = '{"cols":["a"],"col_types":[4],"rows":[';

  test("of one row is 16 MiB", async () => {
    const parts = Array.from({ length: 17 }, () => "x".repeat(MIB));
    const { message } = await failure(reading(`${head}["`, ...parts).all());
    expect(message).toBe("One row is larger than 16 MiB, the most this package reads.");
  });

  test("of what stands beside the rows is 4 MiB", async () => {
    const parts = Array.from({ length: 5 }, () => "x".repeat(MIB));
    const { message } = await failure(reading('{"cols":["', ...parts).all());
    expect(message).toBe(
      "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.",
    );
  });

  test("of columns is 10,000", async () => {
    const columns = Array.from({ length: 10_001 }, (_, at) => `c${at} integer`);
    expect((await failure(reading(jsonOf(table(columns))).all())).message).toBe(
      "This result has more than 10,000 columns. Name the ones to read.",
    );
    expect(await reading(jsonOf(table(columns.slice(1)))).all()).toEqual([]);
  });

  test("of levels is none: a document of any depth is its text, and never the stack of the process", async () => {
    const { all } = reading(`${head}[`, "[".repeat(100_000), "]".repeat(100_000), ']],"rowcount":1}');
    const [[cell] = []] = await all();
    expect(cell).toHaveLength(200_000);
  });
});
