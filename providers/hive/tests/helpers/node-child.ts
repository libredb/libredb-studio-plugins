/** Runs a helper of the tests under Node.js, the runtime Studio serves the package with, bundled for it first. */
import { buildSync } from "esbuild";

export interface NodeChildLimits {
  readonly heapMiB: number;
  readonly timeoutMs: number;
}

/** What the module at `file` printed as JSON, run with `args` after its name. */
export async function runUnderNode(file: string, args: readonly string[], limits: NodeChildLimits): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const bundled = buildSync({ entryPoints: [file], bundle: true, platform: "node", format: "esm", write: false });
  const child = Bun.spawn([node, `--max-old-space-size=${limits.heapMiB}`, "--input-type=module", "-", ...args], {
    stdin: bundled.outputFiles[0]?.contents ?? new Uint8Array(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: limits.timeoutMs,
  });
  // Awaited, so that a server of the test answers the child while it runs.
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`the child ended with ${code}: ${errors}`);
  return JSON.parse(output);
}
