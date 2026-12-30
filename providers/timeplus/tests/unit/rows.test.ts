/** The rows of an answer in parts: every end it can have, and that none of them passes for a whole one. */
import { describe, expect, test } from "bun:test";
import { TimeplusError } from "../../src/errors";
import { AnswerRows } from "../../src/rows";
import { captured, VERSIONS } from "../helpers/captures";
import { exceptionText, finish, rowsText, start } from "../helpers/fake-server";

interface Given {
  readonly format?: string | null;
  readonly most?: number;
  readonly skip?: number;
  /** What ends the parts: their end, a failure, or nothing. */
  readonly ends?: "end" | "silence" | Error;
}

/** The rows of an answer that comes in `parts`. */
function answering(parts: readonly (string | Buffer)[], given: Given = {}) {
  const { format = "JSONCompact", most, skip, ends = "end" } = given;
  const left = parts.map((part) => Buffer.from(part));
  const state = { closed: 0, reads: 0 };
  const answer = {
    headers: { "x-timeplus-query-id": "a", "x-timeplus-format": format },
    async read(): Promise<Buffer | null> {
      state.reads += 1;
      const part = left.shift();
      if (part !== undefined) return part;
      if (ends === "silence") return new Promise(() => undefined);
      if (ends instanceof Error) throw ends;
      return null;
    },
    close: () => void (state.closed += 1),
  };
  const failure = (words: string) => new TimeplusError("query", `failed: ${words}`);
  return { rows: new AnswerRows({ answer: Promise.resolve(answer), failure, skip, most }), state };
}

async function all(rows: AnswerRows): Promise<unknown[][]> {
  const found: unknown[][] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
    const batch = await rows.next();
    found.push(...(batch.rows as unknown[][]));
    done = batch.done;
  }
  return found;
}

const COLUMNS = ["a int64", "b string"];
const TWO = [
  ["1", "x"],
  ["2", '"rows": 1, "exception": "Code: 159. "'],
];
const WHOLE = `${start(COLUMNS)}${rowsText(TWO)}${finish(2)}`;
const READ = [
  [1, "x"],
  [2, TWO[1]![1]],
];

test("a whole answer is read the same however it is cut into parts", async () => {
  const bytes = Buffer.from(WHOLE);
  for (let size = 1; size < bytes.length; size += 7) {
    const parts: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += size) parts.push(bytes.subarray(at, at + size));
    const { rows } = answering(parts);
    // oxlint-disable-next-line no-await-in-loop -- one size after the other.
    expect(await all(rows)).toEqual(READ);
    expect([rows.count, rows.ended, rows.cut, rows.empty]).toEqual([2, true, false, false]);
  }
});

test("an answer that breaks off anywhere is no whole one", async () => {
  const last = WHOLE.indexOf('"rows": 2');
  for (let at = 1; at < last; at += 1) {
    const { rows } = answering([WHOLE.slice(0, at)]);
    // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
    await expect(all(rows)).rejects.toThrow(/broke off before its end|is not one of Timeplus Proton/);
  }
});

describe("the captured ends", () => {
  test.each(VERSIONS)("of Proton %s", async (version) => {
    const read = (name: string) => {
      const { text, format } = captured(version, name);
      return answering([text], { format }).rows;
    };
    const none = read("no rows");
    expect(await all(none)).toEqual([]);
    expect(none.columns).toEqual([{ name: "x", type: "uint8" }]);

    const totals = read("totals");
    expect(await all(totals)).toHaveLength(5);
    expect(totals.totals).toEqual([null, 8]);

    const behind = read("fails behind rows");
    expect(await behind.gather(performance.now() + 1_000).catch((error: Error) => error.message)).toStartWith(
      "failed: Code: 395. DB::Exception: Value passed to 'throw_if'",
    );
    expect(behind.take()).toEqual([[0], [0], [0]]);

    await expect(all(read("over its time"))).rejects.toThrow("failed: Code: 159.");
    await expect(all(read("other format"))).rejects.toThrow(
      "This statement asks for FORMAT CSV, and Studio reads only its own. Leave FORMAT out.",
    );
  });
});

test("an answer without a word has neither columns nor rows", async () => {
  const { rows } = answering([], { format: null });
  expect(await all(rows)).toEqual([]);
  expect([rows.empty, rows.columns]).toEqual([true, undefined]);
});

test("a format whose name is no name is not repeated", async () => {
  await expect(all(answering(["1"], { format: "<b>" }).rows)).rejects.toThrow("asks for FORMAT, and Studio reads");
});

test("another server's JSON is refused", async () => {
  await expect(all(answering(['{"a": 1}']).rows)).rejects.toThrow("The answer is not one of Timeplus Proton.");
  await expect(all(answering(['{"meta": [], "data": [], "rows": 0}']).rows)).rejects.toThrow("is not one of");
  await expect(all(answering([`${start(COLUMNS)}[1]${finish(1)}`]).rows)).rejects.toThrow("is not one of");
});

describe("rows are gathered up to a moment", () => {
  test("and what was being waited for then is the next to come", async () => {
    const { rows } = answering([`${start(COLUMNS)}${rowsText(TWO.slice(0, 1))},`], { ends: "silence" });
    expect(await rows.gather(performance.now() + 30)).toBe("time");
    expect([rows.take(), rows.count, rows.ended]).toEqual([[READ[0]], 1, false]);
    let come: (part: Buffer | null) => void = () => undefined;
    const later = answering([]);
    const waited = new AnswerRows({
      answer: Promise.resolve({
        headers: { "x-timeplus-query-id": "a", "x-timeplus-format": "JSONCompact" },
        read: () => new Promise((resolve) => (come = resolve)),
        close: () => undefined,
      }),
      failure: () => new TimeplusError("query", "no"),
    });
    expect(later.state.reads).toBe(0);
    expect(await waited.gather(performance.now() + 20)).toBe("time");
    come(Buffer.from(WHOLE));
    expect(await waited.gather(performance.now() + 20)).toBe("time");
    come(null);
    expect(await waited.gather(performance.now() + 1_000)).toBe("ended");
    expect(waited.take()).toEqual(READ);
  });

  test("and a failure that came while nobody waited is told to whoever asks next, each time", async () => {
    const { rows } = answering([`${start(COLUMNS)}`], { ends: new TimeplusError("connection", "It broke.") });
    await expect(rows.gather(performance.now() + 100)).rejects.toThrow("It broke.");
    await expect(rows.next()).rejects.toThrow("It broke.");
  });

  test("but no further than what may be held", async () => {
    const many = Array.from({ length: 10_000 }, (_, at) => [String(at), "x"]);
    const { rows, state } = answering([`${start(COLUMNS)}${rowsText(many)},`], { ends: "silence" });
    expect(await rows.gather(performance.now() + 5_000)).toBe("full");
    expect([rows.count, state.reads]).toEqual([10_000, 1]);
    const wide = [["1", "x".repeat(8 * 1_048_576)]];
    expect(
      await answering([`${start(COLUMNS)}${rowsText(wide)},`], { ends: "silence" }).rows.gather(
        performance.now() + 5_000,
      ),
    ).toBe("full");
  });
});

test("rows past the most asked for are left out, and the answer is cut there", async () => {
  const { rows } = answering([WHOLE], { most: 1 });
  expect(await all(rows)).toEqual([READ[0]]);
  expect([rows.count, rows.cut]).toEqual([1, true]);
  const none = answering([start(COLUMNS)], { most: 0, ends: "silence" }).rows;
  expect(await all(none)).toEqual([]);
  expect(none.columns).toHaveLength(2);
});

describe("the bounds", () => {
  test("of one row, of what stands beside the rows, and of the columns", async () => {
    const part = "x".repeat(1_048_576);
    const row = answering([`${start(COLUMNS)}["1","`, ...Array.from({ length: 17 }, () => part)], { ends: "silence" });
    await expect(all(row.rows)).rejects.toThrow("One row is larger than 16 MiB, the most this package reads.");
    const beside = [`${start(COLUMNS)}\n\t],"x": "`, ...Array.from({ length: 5 }, () => part)];
    await expect(all(answering(beside, { ends: "silence" }).rows)).rejects.toThrow("is larger than 4 MiB");
    const wide = Array.from({ length: 10_001 }, (_, at) => `c${at} int8`);
    await expect(all(answering([start(wide)]).rows)).rejects.toThrow(
      "This result has more than 10,000 columns. Name the ones to read.",
    );
  });
});

test("an error behind the rows is the answer's failure, and no text of a cell is one", async () => {
  const words = exceptionText(159, "Timeout exceeded");
  const text = `${start(COLUMNS)}${rowsText(TWO)}${finish(2, `\t"exception": ${JSON.stringify(words)},\n\n`)}`;
  await expect(all(answering([text]).rows)).rejects.toThrow(`failed: ${words}`);
});

test("a close reaches the answer, and none is needed for one that failed", async () => {
  const { rows, state } = answering([WHOLE]);
  rows.close();
  await Bun.sleep(1);
  expect(state.closed).toBe(1);
  const failed = new AnswerRows({
    answer: Promise.reject(new Error("no")),
    failure: () => new TimeplusError("query", ""),
  });
  failed.close();
  await expect(failed.next()).rejects.toThrow("no");
});

describe("the last row of an answer that was stopped", () => {
  test.each([
    ["one that is whole", rowsText([["1", "x"]]), [[1, "x"]]],
    [
      "one behind another",
      rowsText([
        ["1", "x"],
        ["2", "y"],
      ]),
      [
        [1, "x"],
        [2, "y"],
      ],
    ],
    ["none", "", []],
    ["one that is announced", `${rowsText([["1", "x"]])},`, [[1, "x"]]],
    ["one whose list is open", '\n\t\t["1", "x"', []],
    ["one whose text is open", '\n\t\t["1", "x]', []],
  ])("%s", async (_what, text, expected) => {
    const { rows } = answering([`${start(COLUMNS)}${text}`], { ends: "silence" });
    expect(await rows.gather(performance.now() + 30)).toBe("time");
    rows.takeLast();
    expect(rows.take()).toEqual(expected as never);
    expect([rows.count, rows.ended]).toEqual([expected.length, true]);
    rows.takeLast();
    expect(rows.count).toBe(expected.length);
  });
});

test("a row of totals keeps every digit", async () => {
  const body = `${start(COLUMNS)}${rowsText(TWO)}\n\t],\n\n\t"totals": [18446744073709551615, "x"],\n\n\t"rows": 2\n}`;
  const { rows } = answering([body]);
  await all(rows);
  expect(rows.totals).toEqual(["18446744073709551615", "x"]);
});

test("the rows before a page are left out as they come, and what they take is not held", async () => {
  const many = Array.from({ length: 40 }, (_, at) => [String(at), "x".repeat(400_000)]);
  const parts = [start(COLUMNS), ...many.map((row, at) => `${at === 0 ? "" : ","}${rowsText([row])}`), finish(40)];
  const { rows } = answering(parts, { skip: 38, most: 5 });
  // Far more than is held at once came before the first row of the page.
  expect(await rows.gather(performance.now() + 5_000)).toBe("ended");
  expect([rows.take().map(([a]) => a), rows.count, rows.cut]).toEqual([[38, 39], 2, false]);
});

test.each([
  ["a page that begins behind the last row", { skip: 9, most: 5 }, [], false],
  ["a page that the answer ends with", { skip: 1, most: 1 }, [2], true],
  ["a page of the last row alone", { skip: 1, most: 5 }, [2], false],
] as const)("%s", async (_what, given, expected, isCut) => {
  const { rows } = answering([WHOLE], given);
  expect((await all(rows)).map(([a]) => a as number)).toEqual([...expected]);
  expect([rows.count, rows.cut]).toEqual([expected.length, isCut]);
});

test("a failure among the rows that are left out is a failure, and one behind the page is not", async () => {
  const failing = [`${start(COLUMNS)}${rowsText(TWO)}`, '\n\t],\n\n\t"rows": 2,\n\n\t"exception": "Code: 159. no"\n}'];
  await expect(all(answering(failing, { skip: 5, most: 1 }).rows)).rejects.toThrow("failed: Code: 159. no");
  expect((await all(answering(failing, { skip: 0, most: 2 }).rows)).length).toBe(2);
});
