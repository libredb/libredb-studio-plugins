/**
 * The rows of an answer in parts: that however the text is cut, the rows and the end are the same, that an answer that
 * ends early is never taken for a whole one, and that no part of an answer is held beyond its bound.
 */
import { describe, expect, test } from "bun:test";
import { encodeValue } from "@libredb/provider-sdk/values";
import { refusalOf } from "../../src/refusals";
import { AnswerRows } from "../../src/rows";

const FRONT = '{"output":[{"records":{"schema":{"column_schemas":';
const HEAD = `${FRONT}[{"name":"a","data_type":"Int64"},{"name":"b","data_type":"String"}]},"rows":[`;
const closing = (total: number, more = "") => `],"total_rows":${total}${more}}}],"execution_time_ms":12}`;

const BROKE_OFF = "The answer broke off before its end, so the rows shown are not all.";
const NOT_GREPTIMEDB = "The answer is not one of GreptimeDB. Check Host and Port.";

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
    failure: (body) => refusalOf({ status: 200, body }, []),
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
  return { rows: got, count: rows.rowCount, affected: rows.affected, lists, said, closed };
}

const halves = (text: string): string[][] =>
  Array.from({ length: text.length }, (_, at) => [text.slice(0, at), text.slice(at)]);

const FRAME_END = '}],"execution_time_ms":1}';
const ANSWERS: readonly (readonly [string, string, readonly unknown[][]])[] = [
  [
    "a whole answer",
    `${HEAD}[1,"x"],[9007199254740993,null]${closing(2)}`,
    [
      [1, "x"],
      ["9007199254740993", null],
    ],
  ],
  ["no row", `${HEAD}${closing(0)}`, []],
  ["figures beside the rows", `${HEAD}[1,"x"]${closing(1, ',"metrics":{"greptime_exec_read_cost":0}')}`, [[1, "x"]]],
  [
    "a cell that reads like the end",
    `${HEAD}[1,${JSON.stringify(`]${FRAME_END}`)}],[2,${JSON.stringify(FRAME_END)}]${closing(2)}`,
    [
      [1, `]${FRAME_END}`],
      [2, FRAME_END],
    ],
  ],
  ["space behind the end", `${HEAD}[1,"x"]${closing(1)}\n`, [[1, "x"]]],
];

describe.each(ANSWERS)("%s", (_name, text, rows) => {
  test("is read alike however it is cut", async () => {
    for (const parts of [[text], ...halves(text), [...text]]) {
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
      expect(await readAll(parts)).toEqual({
        rows,
        count: rows.length,
        affected: undefined,
        lists: 1,
        said: undefined,
        closed: 1,
      } as never);
    }
  });

  test("is never taken for whole where it ends early", async () => {
    for (let end = 0; end < text.trimEnd().length; end += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
      const { said, count } = await readAll([text.slice(0, end)]);
      expect([typeof said, count]).toEqual(["string", undefined]);
    }
  });
});

test.each([
  ["a wrong number of rows", `${HEAD}[1,"x"]${closing(2)}`],
  ["no number of rows", `${HEAD}[1,"x"]]}}],"execution_time_ms":1}`],
  ["a second output", `${HEAD}[1,"x"]],"total_rows":1}},{"affectedrows":1}],"execution_time_ms":1}`],
  ["no JSON among the rows", `${HEAD}[1,"x"],[nope]${closing(2)}`],
  ["no list of rows", `${FRONT}[]},"total_rows":0}}],"execution_time_ms":1}`],
])("%s is no end", async (_name, text) => {
  expect((await readAll([text])).said).toBe(BROKE_OFF);
  expect((await readAll([...text])).said).toBe(BROKE_OFF);
});

test.each([
  ["a row too short", `${HEAD}[1]${closing(1)}`],
  ["a row too long", `${HEAD}[1,"x",2]${closing(1)}`],
  ["a row that is none", `${HEAD}{"a":1}${closing(1)}`],
  ["no columns", `{"output":[{"records":{"rows":[[1]],"total_rows":1}}],"execution_time_ms":1}`],
  ["a column without a type", `${FRONT}[{"name":"a"}]},"rows":[${closing(0)}`],
  ["nothing", ""],
  ["another object", "{}"],
  ["a page", "<html>"],
  ["the start of one", '{"output":[{"rec'],
  ["two outputs", '{"output":[{"affectedrows":1},{"affectedrows":2}],"execution_time_ms":1}'],
  ["no output", '{"output":[],"execution_time_ms":1}'],
  ["a count below zero", '{"output":[{"affectedrows":-1}],"execution_time_ms":1}'],
])("%s is no answer of GreptimeDB", async (_name, text) => {
  expect(await readAll([text])).toMatchObject({ said: NOT_GREPTIMEDB, rows: [] });
  expect(await readAll([...text])).toMatchObject({ said: NOT_GREPTIMEDB, rows: [] });
});

test("a statement without rows says how many it changed, and one that came to nothing has no columns", async () => {
  const written = '{"output":[{"affectedrows":3}],"execution_time_ms":1}';
  for (const parts of [[written], [...written]]) {
    // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
    expect(await readAll(parts)).toMatchObject({ affected: 3, rows: [], lists: 0, said: undefined });
  }
  expect(await readAll([`${FRONT}[]},"rows":[${closing(0)}`])).toMatchObject({ rows: [], count: 0, said: undefined });
});

test("an error that comes as a success is one", async () => {
  expect((await readAll(['{"code":3000,"error":"It failed","execution_time_ms":1}'])).said).toBe("It failed.");
});

test("a batch holds what one piece of the answer gave, however large the part it came in", async () => {
  const row = `[1,"${"x".repeat(1_000)}"]`;
  const count = 5_000;
  const text = `${HEAD}${Array.from({ length: count }, () => row).join(",")}${closing(count)}`;
  let given = false;
  const rows = new AnswerRows({
    answer: { read: async () => (given ? null : ((given = true), Buffer.from(text))), close: () => undefined },
    failure: () => {
      throw new Error("no error came");
    },
  });
  await rows.begin(() => undefined);
  const batches: number[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    const batch = await rows.next();
    batches.push(batch.rows.length);
    done = batch.done === true;
  }
  expect(batches.reduce((sum, each) => sum + each, 0)).toBe(count);
  expect(Math.max(...batches)).toBeLessThan(1_050);
});

function* endless(first: string, part: string, limitMib: number) {
  yield first;
  const piece = part.repeat(Math.ceil(1_048_576 / part.length));
  for (let sent = 0; sent < limitMib; sent += 1) yield piece;
}

test("a row, what stands beside the rows and the columns are bounded", async () => {
  expect((await readAll(endless(`${HEAD}[1,"`, "x", 40))).said).toBe(
    "One row is larger than 16 MiB, the most this package reads.",
  );
  const rest = "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.";
  expect((await readAll(endless('{"other":"', "x", 40))).said).toBe(rest);
  expect((await readAll(endless(`${FRONT}"`, "x", 40))).said).toBe(rest);
  expect((await readAll(endless(`${HEAD}[1,"x"]],"z":"`, "x", 40))).said).toBe(rest);
  const columns = Array.from({ length: 10_001 }, () => '{"name":"a","data_type":"Int8"}').join(",");
  expect((await readAll([`${FRONT}[${columns}]},"rows":[${closing(0)}`])).said).toBe(
    "This result has more than 10,000 columns. Name the ones to read.",
  );
});

/** A document of `levels` lists and objects in each other, with signs of a document inside of its texts. */
const nested = (levels: number): string => {
  const pairs = Math.floor(levels / 2);
  return `${'{"a\\"]},[":['.repeat(pairs)}${levels % 2 === 1 ? "[9007199254740993]" : '"]\\\\"'}${"]}".repeat(pairs)}`;
};

test("a document nested too deep for a cell is its text, and no other cell is changed", async () => {
  const front = `${FRONT}[{"name":"n","data_type":"Int64"},{"name":"j","data_type":"Json"},{"name":"k","data_type":"Json"}]},"rows":[`;
  for (const [levels, isText] of [
    [1, false],
    [253, false],
    [254, true],
    [256, true],
    [511, true],
    [512, true],
    [2_000, true],
  ] as const) {
    const [deep, flat] = [nested(levels), nested(2)];
    const text = `${front}[1,${flat},${flat}],[9007199254740993,${flat},${deep}],[3,null,[1,{}]]${closing(3)}`;
    for (const parts of [[text], [...text]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { rows, said } = await readAll(parts);
      expect([levels, said, rows.length]).toEqual([levels, undefined, 3]);
      expect(rows[0]).toEqual([1, JSON.parse(flat), JSON.parse(flat)]);
      expect(rows[1]?.slice(0, 2)).toEqual(["9007199254740993", JSON.parse(flat)]);
      expect(typeof rows[1]?.[2]).toBe(isText ? "string" : "object");
      if (isText) expect(rows[1]?.[2]).toBe(deep);
      expect(() => encodeValue({ rows } as never)).not.toThrow();
      expect(rows[2]).toEqual([3, null, [1, {}]]);
    }
  }
});

test("the places of the documents too deep are counted in each row, and one that a cell can hold is no text", async () => {
  const [held, deep] = [nested(253), nested(254)];
  const front = `${FRONT}[{"name":"a","data_type":"Json"},{"name":"b","data_type":"Json"}]},"rows":[`;
  const parts = [Buffer.from(`${front}[[1,2],[3]],[${held},${deep}],[1,${nested(200)}]${closing(3)}`), null];
  const rows = new AnswerRows({
    answer: { read: async () => parts.shift() ?? null, close: () => undefined },
    failure: () => {
      throw new Error("no error came");
    },
  });
  await rows.begin(() => undefined);
  expect((await rows.next()).rows[1]?.map((cell) => typeof cell)).toEqual(["object", "string"]);
  expect([...rows.textPlaces]).toEqual([1]);
});

test("the documents of a very large row stay text, and are named by their places", async () => {
  const document = `[${"[0],".repeat(300_000)}0]`;
  const text = `${FRONT}[{"name":"a","data_type":"Json"},{"name":"b","data_type":"Binary"}]},"rows":[[${document},[1,2]]${closing(1)}`;
  const parts = [Buffer.from(text), null];
  const rows = new AnswerRows({
    answer: { read: async () => parts.shift() ?? null, close: () => undefined },
    failure: () => {
      throw new Error("no error came");
    },
  });
  await rows.begin(() => undefined);
  const [row] = (await rows.next()).rows;
  expect(row?.[0]).toBe(document);
  expect([...rows.textPlaces]).toEqual([0]);
  expect(row?.[1]).toBe("0x0102");
});
