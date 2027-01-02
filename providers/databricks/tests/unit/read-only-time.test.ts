/**
 * The time a statement of the longest length takes to be read, by the gate and by the reader of its end. Each text is
 * read in a child process with a bound on its memory and its time, so a reader that is not linear fails here in seconds.
 */
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const UNITS = [
  "(", "[", "]", "[[", "'", '"', "''", "/", "/*", "/* */", "/*/", "-", "--", "--\n", "\r", "\n", "$", "$a", "$a$", "\\", ";", "; ",
  " ", "a", "a ", "é", "`", "`a`", "TABLE ", "TABLE(", "EXPLAIN ", "EXPLAIN(", "EXPLAIN ANALYZE ", "1", ".", "1e5", ",", "E'", "E''", "U&'", "'a'[",
  "NOT ", "NOT(", "SELECT(", "(SELECT(", "(SELECT (a) FROM ", "WITH a AS (", "abs(", "to_json(a,", "from_json(a,'b',map('mode','c'),", "a.", "1.", "--\\\n", "WITH ", "CREATE PROCEDURE ", "BEGIN ",
]; // prettier-ignore

test("4 MiB of any unit are read in seconds", async () => {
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
    const { withoutTerminator } = await import(${JSON.stringify(load(reading))});
    const { shapeOf } = await import(${JSON.stringify(load(shape))});
    const slow = [];
    for (const unit of ${JSON.stringify(UNITS)}) for (const head of ["", "SELECT "]) {
      const text = head + unit.repeat(Math.floor(4194304 / unit.length));
      const started = performance.now();
      refuseWrite(text);
      withoutTerminator(text);
      shapeOf(text);
      const ms = performance.now() - started;
      if (ms > 4000) slow.push([head, unit, Math.round(ms)]);
    }
    process.stdout.write(JSON.stringify(slow));
  `;
  const child = Bun.spawn([node, "--max-old-space-size=256", "--input-type=module", "-e", program], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 150_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ stdout, stderr, exitCode }).toEqual({ stdout: "[]", stderr: "", exitCode: 0 });
}, 160_000);
