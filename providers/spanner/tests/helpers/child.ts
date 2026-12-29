/**
 * A program over a module of the package in a Node.js process of its own, bounded in memory and in time, so a bound
 * that does not hold fails the child and not the test process.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

const SRC = path.join(import.meta.dir, "..", "..", "src");

/**
 * Runs `body`, the inside of an async function behind `imports` of modules of `src/`, with a heap of `heapMb`, at
 * most `ms` and `env` beside this process's variables, and answers what it printed.
 */
export async function inChild(
  imports: string,
  body: string,
  heapMb = 256,
  ms = 30_000,
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const directory = mkdtempSync(path.join(tmpdir(), "spanner-child-"));
  try {
    const { outputFiles } = await build({
      stdin: { contents: `${imports}\nvoid (async () => {${body}})();`, resolveDir: SRC, loader: "ts" },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    });
    const file = path.join(directory, "program.cjs");
    writeFileSync(file, outputFiles[0]?.text ?? "");
    const child = Bun.spawn([node, `--max-old-space-size=${heapMb}`, file], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: ms,
      env: { ...process.env, ...env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0)
      throw new Error(`the child ended with ${child.signalCode ?? exitCode}: ${stderr.slice(0, 2_000)}`);
    return stdout.trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
