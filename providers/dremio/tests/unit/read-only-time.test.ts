/**
 * The time a long statement takes to be read, by the gate and by the reader of its end. Each text is read in a child
 * process with a bound on its memory and its time. The texts have an eighth of the longest length: a reader that is not
 * linear takes far more than the bound for one of them, and one that is takes a few milliseconds.
 */
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const UNITS = [
  "(", "[", "]", "[[", "'", '"', "''", "/", "/*", "/* */", "/*/", "/**", "//", "//\n", "-", "--", "--\n", "\r", "\n", "$", "$a", "$a$", "\\", ";", "; ",
  " ", "a", "a ", "é", "`", "`a`", "TABLE ", "TABLE(", "EXPLAIN ", "EXPLAIN(", "EXPLAIN ANALYZE ", "1", ".", "1e5", ",", "E'", "E''", "U&'", "'a'[",
  "NOT ", "NOT(", "SELECT(", "(SELECT(", "(SELECT (a) FROM ", "WITH a AS (", "abs(", "f(", ", f(a) AS (", ", f(a, b", "GROUPING SETS (", "a.", "1.", "WITH ", "DROP ", "$$", "\"a\"(",
  "abs(1), ", "abs(abs(1)), ", "\"abs\" (1), ", "GROUPING SETS ((a), (b)), ", "(a), ", "IN (1) ", "(SELECT 1), ", "f(a) AS (SELECT 1), ", "sys.reflection_lineage('a'), ", "CAST(1 AS DECIMAL(5, 2)), ",
]; // prettier-ignore

test.each(["", "SELECT "])(
  "128 KiB of any unit behind %j is read in milliseconds",
  async (head) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const bundle = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL("../../src/read-only.ts", import.meta.url)),
        fileURLToPath(new URL("../../src/reading.ts", import.meta.url)),
        fileURLToPath(new URL("../../src/statement-shape.ts", import.meta.url)),
      ],
      target: "node",
      naming: "[name].mjs",
    });
    const [gate, reading, shape] = await Promise.all(bundle.outputs.map((output) => output.text()));
    const load = (text: string | undefined) =>
      `data:text/javascript;base64,${Buffer.from(text ?? "").toString("base64")}`;
    const program = `
    const { refuseWrite } = await import(${JSON.stringify(load(gate))});
    const { oneStatement, piecesOf } = await import(${JSON.stringify(load(reading))});
    const { shapeOf } = await import(${JSON.stringify(load(shape))});
    const slow = [];
    for (const unit of ${JSON.stringify(UNITS)}) {
      const text = ${JSON.stringify(head)} + unit.repeat(Math.floor(131072 / unit.length));
      const started = performance.now();
      refuseWrite(text);
      const pieces = piecesOf(text);
      oneStatement(text, pieces);
      shapeOf(text, pieces);
      const ms = performance.now() - started;
      if (ms > 400) slow.push([unit, Math.round(ms)]);
    }
    process.stdout.write(JSON.stringify(slow));
  `;
    const child = Bun.spawn([node, "--max-old-space-size=256", "--input-type=module", "-e", program], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 50_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ stdout, stderr, exitCode }).toEqual({ stdout: "[]", stderr: "", exitCode: 0 });
  },
  60_000,
);
