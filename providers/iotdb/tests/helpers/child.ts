/**
 * Runs a helper of the tests under Node.js, the runtime Studio serves the package with, bundled for it first, within a
 * heap and a time of its own, so what grows without a bound ends the child and not the test run.
 */
import { buildSync } from "esbuild";

export interface ChildLimits {
  readonly heapMiB: number;
  readonly timeoutMs: number;
}

/** What the module at `file` printed as JSON, run with `args` after its name. */
export async function runUnderNode(file: string, args: readonly string[], limits: ChildLimits): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const bundled = buildSync({ entryPoints: [file], bundle: true, platform: "node", format: "esm", write: false });
  const child = Bun.spawn([node, `--max-old-space-size=${limits.heapMiB}`, "--input-type=module", "-", ...args], {
    stdin: bundled.outputFiles[0]!.contents,
    stdout: "pipe",
    stderr: "pipe",
    timeout: limits.timeoutMs,
  });
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`the child ended with ${code}: ${errors.slice(0, 2_000)}`);
  return JSON.parse(output);
}
