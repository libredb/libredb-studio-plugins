/**
 * What an answer of many small parts takes of the memory, which is far more than its bytes once each part is an object:
 * each answer is read by a Node.js of its own, whose memory and time are bounded.
 */
import { beforeAll, expect, test } from "bun:test";
import path from "node:path";

const HELPERS = path.join(import.meta.dir, "..", "helpers");
const TOO_MANY = "One row, or what stands beside the rows, has more than 100,000 parts, the most this provider reads.";
const BESIDE = "What stands beside the rows of this answer is larger than 1 MiB, the most this provider reads.";
const BROKE_OFF = "The server broke off its answer before its end. Narrow the query, or give it more time.";
/** Of the process beside what it took at its start. The largest text here is 16 MiB, held as bytes and as a text. */
const MOST_MIB = 300;

let readers = "";
beforeAll(async () => {
  const built = await Bun.build({ entrypoints: [path.join(HELPERS, "readers.ts")], target: "node", format: "esm" });
  const code = await (built.outputs[0] as Blob).text();
  readers = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
}, 60_000);

test.each([
  ["a row of empty values", 0, TOO_MANY],
  ["a row of empty lists", 0, TOO_MANY],
  ["a row of numbers", 0, TOO_MANY],
  ["a row that nests", 0, BROKE_OFF],
  ["rows of nothing", 5_592_406, ""],
  ["a text of escapes", 1, ""],
  ["a million names", 0, BESIDE],
  ["a million links", 0, BESIDE],
  ["a million groups", 0, TOO_MANY],
  ["a term that nests", 0, BROKE_OFF],
  ["a line of escapes", 1, ""],
  ["a line of backslashes", 1, ""],
  ["a line of blanks", 0, BROKE_OFF],
  ["blank lines", 0, ""],
  ["lines of remarks", 0, ""],
  ["short lines", 1_198_373, ""],
])(
  "%s",
  async (name, rows, said) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const child = Bun.spawn([node, "--max-old-space-size=128", path.join(HELPERS, "answer-memory.ts"), name], {
      stdin: new Blob([readers]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, error }).toEqual({ code: 0, error: "" });
    const answer = JSON.parse(out) as { readonly rows: number; readonly said: string; readonly grown: number };
    expect([answer.rows, answer.said]).toEqual([rows, said]);
    expect(answer.grown).toBeLessThan(MOST_MIB);
  },
  90_000,
);
