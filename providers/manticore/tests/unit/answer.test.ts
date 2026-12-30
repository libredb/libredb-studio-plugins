/** The reader of an answer, over what three versions answered and over what no server of Manticore's would. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAnswer, type ResultSet } from "../../src/answer";
import { captures, VERSIONS } from "../helpers/captures";
import { set } from "../helpers/fake-server";

const NOT_IT = "This address did not answer as Manticore does. Check Host and Port.";

function read(text: string): readonly ResultSet[] {
  const answer = readAnswer(text);
  if ("error" in answer) throw new Error(`an error: ${answer.error}`);
  return answer.sets;
}

function thrown(text: string): string {
  try {
    readAnswer(text);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

describe.each(VERSIONS)("%s", (version) => {
  const all = captures(version);
  const rowsOf = (start: string) => read(all.find(({ sql }) => sql.startsWith(start))?.text ?? "")[0]?.rows;

  test("every captured answer is read, an error by its form and never by its status", () => {
    for (const { sql, status, text } of all) {
      const answer = readAnswer(text);
      expect([sql, "error" in answer]).toEqual([sql, text.startsWith("{")]);
      if ("sets" in answer) expect(status).toBe(200);
      else expect(answer.error.length).toBeGreaterThan(5);
    }
  });

  test("whole numbers keep their digits, and one name twice is two columns", () => {
    expect(rowsOf("SELECT id, id,")).toEqual([
      [1, 1, 7],
      [3, 3, 0],
      ["9223372036854775807", "9223372036854775807", 4_294_967_295],
    ]);
    const [, third] = rowsOf("SELECT * FROM types") ?? [];
    expect(third?.[5]).toBe(9_007_199_254_740_991);
    expect(rowsOf("SELECT * FROM types")?.[0]?.slice(1, 6)).toEqual([
      ...["red fox", 'it\'s \\ "here"', "ü\n", 7, "9007199254740993"],
    ]);
  });

  test("a float without an end stays the server's word for it", () => {
    expect(rowsOf("SELECT id, 1e30")).toEqual([[1, "inf", "-inf", 0]]);
  });

  test("the cells a LEFT JOIN leaves out are counted, whatever name the ones behind them have", () => {
    const [joined] = read(all.find(({ sql }) => sql.includes("LEFT JOIN"))?.text ?? "");
    expect(joined?.leftOut).toBe(1);
    expect(joined?.rows[1]).toEqual([3, 0, null]);
    const mixed = '"columns":[{"a":{"type":"long"}},{"b":{"type":"long"}}],"data":[{"a":1},{"a":1,"b":2}]';
    expect(read(`[{${mixed},"total":2,"error":""}]`)[0]?.leftOut).toBe(1);
  });

  test("an answer that is cut at any byte is no answer", () => {
    for (const { text } of all.filter(({ text: { length } }) => length < 1_500)) {
      for (let end = 0; end < text.trimEnd().length; end += 1) expect(thrown(text.slice(0, end))).not.toBe("");
    }
  });
});

describe("a form", () => {
  test("of Buddy's: the members in another order, no error beside columns, a row that is a list, another name", () => {
    expect(read('[{"total":1,"warning":"w","columns":[{"a":{"type":"long"}}],"data":[{"a":1}]}]')).toEqual([
      { columns: [{ name: "a", type: "long" }], rows: [[1]], leftOut: 0, total: 1, warning: "w" },
    ]);
    const head = '[{"total":1,"error":"","columns":[{"VERSION()":{"type":"string"}}]';
    expect(read(`${head},"data":[{"Value":"x"}]}]`)[0]?.rows).toEqual([["x"]]);
    expect(read(`${head},"data":[[]]}]`)[0]?.rows).toEqual([[null]]);
    expect(read(`${head}}]`)[0]?.rows).toEqual([]);
  });

  test("of a write: no columns, and the rows it changed", () => {
    expect(read('[{"total":3,"error":"","warning":"cut"}]')).toEqual([
      { columns: undefined, rows: [], leftOut: 0, total: 3, warning: "cut" },
    ]);
  });

  test("of an error, in an object with any status and in a later set", () => {
    expect(readAnswer('{"error":"no \\u0041"}')).toEqual({ error: "no A" });
    expect(readAnswer('{"other":[1,{"a":"b"}],"error":"no"} ')).toEqual({ error: "no" });
    expect(readAnswer(`[${set(["a"], [["x"]])},{"error":"later","total":0}]`)).toEqual({ error: "later" });
    const two = `[{"error":"first","total":0},{"error":"second","total":0},${set(["a"], [["x"]])}]`;
    expect(readAnswer(two)).toEqual({ error: "first" });
  });

  test.each([
    ...[
      "",
      "x",
      "1",
      "null",
      "[]",
      "{}",
      '{"error":""}',
      '{"error":1}',
      '{"error":"a"}x',
      '{"ok":true}',
      "[1]",
      "[{}]",
    ],
    '[{"total":1}]',
    '[{"error":""}]',
    '[{"total":-1,"error":""}]',
    '[{"total":"1","error":""}]',
    '[{"total":99999999999999999999,"error":""}]',
    '[{"data":[{"a":1}],"columns":[{"a":{"type":"long"}}],"total":1,"error":""}]',
    '[{"columns":[{}],"total":0,"error":""}]',
    '[{"columns":[{"a":{"type":"long"},"b":{"type":"long"}}],"total":0,"error":""}]',
    '[{"columns":[{"a":{"type":"long"}},{"b":{"type":"long"}}],"data":[{"b":1}],"total":1,"error":""}]',
    '[{"columns":[{"a":{"type":"long"}}],"data":[{"a":1,"b":2}],"total":1,"error":""}]',
    '[{"columns":[{"a":{"type":"long"}}],"data":[{"a":1}],"data":[],"total":1,"error":""}]',
    '[{"columns":[{"a":{"type":"string"}}],"data":[{"a":"\\x"}],"total":1,"error":""}]',
    `${set(["a"], [["x"]])}`,
    `[${set(["a"], [["x"]])}] x`,
  ])("that is none of Manticore's: %s", (text) => {
    expect(thrown(text)).toBe(NOT_IT);
  });

  test.each(["infx", "Infinity", "true", "01", "+1", "1.", ".5", "1e", "--1", "0x1", "[1]", '{"a":1}'])(
    "with a cell that is no number: %s",
    (bare) => {
      expect(thrown(`[${set(["a:long"], [[{ bare }]])}]`)).toBe(
        "The server wrote something that is no number in the column a, so this answer cannot be read.",
      );
    },
  );
});

describe("a hostile answer is refused in little memory and time", () => {
  const folder = mkdtempSync(join(tmpdir(), "manticore-answer-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  beforeAll(async () => {
    const entrypoints = [join(import.meta.dir, "../helpers/hostile-answer.ts")];
    await Bun.build({ entrypoints, outdir: folder, naming: "case.mjs", target: "node" });
  });

  test.each([
    ["too many rows", 256, "This answer has more than 5,000,000 cells, the most this package reads."],
    ["too many small rows", 256, "This answer has more than 1,100,000 rows, the most this package reads."],
    ["too many rows in two results", 256, "This answer has more than 1,100,000 rows, the most this package reads."],
    ["as many small rows as are read", 256, "read 1100000 rows"],
    ["too many rows without a column", 256, "This answer has more than 5,000,000 cells, the most this package reads."],
    ["too many rows by width", 256, "This answer has more than 5,000,000 cells, the most this package reads."],
    ["too many columns", 256, "This answer has more than 10,000 columns, the most this package reads."],
    ["too many results", 256, "This answer has more than 100 results, the most this package reads."],
    ["brackets in brackets", 256, NOT_IT],
    ["objects in objects", 256, NOT_IT],
    [
      "a word without an end",
      256,
      "The server wrote something that is no number in the column a, so this answer cannot be read.",
    ],
    ["backslashes without an end", 256, NOT_IT],
    ["spaces without an end", 256, NOT_IT],
  ])("%s", async (name, megabytes, sentence) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const child = Bun.spawn([node, `--max-old-space-size=${megabytes}`, join(folder, "case.mjs"), name], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5_000,
    });
    expect([await new Response(child.stdout).text(), await child.exited]).toEqual([sentence, 0]);
  });
});
