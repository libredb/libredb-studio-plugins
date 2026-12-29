/**
 * The rows of an answer in parts: that however the text is cut, the rows and the end are the same, that an error behind
 * rows is told, and that no part of an answer is held beyond its bound.
 */
import { describe, expect, test } from "bun:test";
import { TAIL_BYTES } from "../../src/answer";
import { failureOf } from "../../src/refusals";
import { AnswerRows } from "../../src/rows";
import { captured, VERSIONS } from "../helpers/captures";

const HEAD =
  '{"query":"q","columns":[{"name":"a","type":"LONG"},{"name":"b","type":"STRING"}],"timestamp":-1,"dataset":[';

/** Reads `parts` to the end; answers what came until then. */
async function readAll(parts: Iterable<Buffer | string>) {
  const source = parts[Symbol.iterator]();
  let closed = 0;
  const rows = new AnswerRows({
    answer: {
      read: async () => {
        const { value, done } = source.next();
        return done === true ? null : Buffer.from(value);
      },
      close: () => {
        closed += 1;
      },
    },
    failure: (error) => failureOf(error, []),
  });
  const got: (readonly unknown[])[] = [];
  let [lists, error]: [number, unknown] = [0, undefined];
  try {
    await rows.begin(() => {
      lists += 1;
    });
    for (let done = rows.columns === undefined; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
      const batch = await rows.next();
      got.push(...batch.rows);
      done = batch.done === true;
    }
  } catch (thrown) {
    error = thrown;
  }
  const said = error instanceof Error ? error.message : error;
  rows.close();
  return { rows: got, count: rows.rowCount, write: rows.write, lists, said, closed };
}

const halves = (text: string): string[][] =>
  Array.from({ length: text.length }, (_, at) => [text.slice(0, at), text.slice(at)]);

const LATE = "It failed.";
const ANSWERS: readonly (readonly [string, string, readonly unknown[][], string | undefined])[] = [
  [
    "a whole answer",
    `${HEAD}["1","x"],["9007199254740993",null]],"count":2}`,
    [
      [1, "x"],
      ["9007199254740993", null],
    ],
    undefined,
  ],
  ["no row", `${HEAD}],"count":0}`, [], undefined],
  ["an error behind a row", `${HEAD}["1","x"]],"count":1,"error":"It failed", "errorPos":0}`, [[1, "x"]], LATE],
  ["an error inside a row", `${HEAD}["1","x"],["2"]],"count":2,"error":"It failed", "errorPos":0}`, [[1, "x"]], LATE],
  ["an error before a cell", `${HEAD}["1","x"],[]],"count":2,"error":"It failed","errorPos":3}`, [[1, "x"]], LATE],
  ["an error behind a closed list", `${HEAD}["1","x"]]],"count":1,"error":"It failed","errorPos":3}`, [[1, "x"]], LATE],
  [
    "a cell that reads like an end",
    `${HEAD}["1","],\\"count\\":1,\\"error\\":\\"no\\", \\"errorPos\\":0}"]],"count":1}`,
    [[1, '],"count":1,"error":"no", "errorPos":0}']],
    undefined,
  ],
];

describe.each(ANSWERS)("%s", (_name, text, rows, said) => {
  test("is read alike however it is cut", async () => {
    const whole = await readAll([text]);
    expect(whole.said).toEqual(said);
    // An error that is there before the first pull is the answer, without the rows before it.
    if (said === undefined) expect(whole).toMatchObject({ rows, count: rows.length });
    for (const parts of [...halves(text), [...text]]) {
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
      const cut = await readAll(parts);
      expect(cut.said).toEqual(said);
      if (said === undefined) expect(cut).toMatchObject({ rows, count: rows.length });
      else expect(rows).toEqual(expect.arrayContaining(cut.rows as unknown[][]));
      expect(cut.lists).toBeLessThanOrEqual(1);
    }
  });

  test("is never taken for whole where it ends early", async () => {
    for (let end = 0; end < text.length; end += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
      expect(typeof (await readAll([text.slice(0, end)])).said).toBe("string");
    }
  });
});

test("a list whose end is not there says that the rows are not all, behind the rows that came", async () => {
  const { rows, said, lists } = await readAll([`${HEAD}["1","x"],`, `["2","y"],`]);
  expect(rows).toEqual([
    [1, "x"],
    [2, "y"],
  ]);
  expect([said, lists]).toEqual(["The answer broke off before its end, so the rows shown are not all.", 1]);
});

test.each([
  [[`${HEAD}["1"],["2","y"]],"count":2}`], []],
  // Nothing behind such a row is one.
  [[`${HEAD}["1","x"],["2"],["3","y"],`, '["4","z"]],"count":4}'], [[1, "x"]]],
])("a row with too few cells and no error behind it is no end: %j", async (parts, rows) => {
  const said = "The answer broke off before its end, so the rows shown are not all.";
  expect(await readAll(parts)).toMatchObject({ said, rows });
});

test.each([
  ['{"ddl":"OK"}', "ddl"],
  ['{"dml":"OK"}', "dml"],
  ['{"dml":"OK","updated":3}', "dml"],
] as const)("a statement without rows says what it was: %s", async (text, write) => {
  expect(await readAll([text])).toMatchObject({ write, rows: [], count: 0, lists: 0, said: undefined });
});

test.each([
  "",
  "{}",
  "[]",
  "<html>",
  '{"ddl":1}',
  '{"dataset":[[1]]}',
  '{"columns":[],"dataset":[[]]}',
  `${HEAD}{"a":1}]}`,
  `${HEAD}["1","x",2]]}`,
])("an answer QuestDB does not write is refused: %s", async (text) => {
  expect((await readAll([text])).said).toBe("The answer is not one of QuestDB. Check Host and Port.");
});

test.each([['{"query":"q","error":"It failed","position":3}'], ['{"error":"It failed"}']])(
  "an error without rows is one whatever its status: %s",
  async (text) => {
    expect((await readAll([text])).said).toBe(LATE);
  },
);

test.each(VERSIONS)("the ends QuestDB %s was captured with are read in parts of any size", async (version) => {
  for (const sql of [
    "select x, lpad('', (case when x = 3 then 2000000 else 2 end)::int, 'x') a from long_sequence(5)",
    "select lpad('', (case when x = 3 then 2000000 else 2 end)::int, 'x') a, x from long_sequence(5)",
  ]) {
    const { text } = captured(version, sql);
    for (const size of [1, 7, 64, 100_000]) {
      const parts = Array.from({ length: Math.ceil(text.length / size) }, (_, at) =>
        text.slice(at * size, (at + 1) * size),
      );
      // oxlint-disable-next-line no-await-in-loop -- one size after the other.
      const { said } = await readAll(parts);
      expect(said).toStartWith("breached memory limit set for lpad");
    }
  }
});

test("an error behind more text than is kept of an end is still found", async () => {
  const wide = "x".repeat(TAIL_BYTES * 3 + 17);
  const text = `${HEAD}["1","${wide}"],["2"]],"count":2,"error":"It failed", "errorPos":0}`;
  for (const size of [997, TAIL_BYTES, TAIL_BYTES + 1, text.length]) {
    const parts = Array.from({ length: Math.ceil(text.length / size) }, (_, at) =>
      text.slice(at * size, (at + 1) * size),
    );
    // oxlint-disable-next-line no-await-in-loop -- one size after the other.
    expect((await readAll(parts)).said).toBe(LATE);
  }
});

test("an error is found wherever it lies in what is kept of an end", async () => {
  const end = '"]]],"count":1,"error":"It failed","errorPos":0}';
  for (let before = 1; before < end.length; before += 1) {
    const start = `${HEAD}["1","`;
    const parts = [start + "x".repeat(TAIL_BYTES - before - start.length), end];
    // oxlint-disable-next-line no-await-in-loop -- one place after the other.
    expect((await readAll(parts)).said).toBe(LATE);
  }
});

function* endless(first: string, part: string, limitMib: number) {
  yield first;
  const piece = part.repeat(Math.ceil(1_048_576 / part.length));
  for (let sent = 0; sent < limitMib; sent += 1) yield piece;
}

test("a row, what stands beside the rows and the columns are bounded", async () => {
  expect((await readAll(endless(`${HEAD}["1","`, "x", 40))).said).toBe(
    "One row is larger than 16 MiB, the most this package reads.",
  );
  const rest = "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.";
  expect((await readAll(endless('{"query":"', "x", 40))).said).toBe(rest);
  expect((await readAll(endless(`${HEAD}["1","x"]],"z":"`, "x", 40))).said).toBe(rest);
  const columns = Array.from({ length: 10_001 }, () => '{"name":"a","type":"INT"}').join(",");
  expect((await readAll([`{"columns":[${columns}],"dataset":[]}`])).said).toBe(
    "This result has more than 10,000 columns. Name the ones to read.",
  );
});
