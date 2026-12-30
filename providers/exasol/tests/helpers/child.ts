/**
 * Runs a helper of the tests in a process of its own, bundled for it first: under Node.js, the runtime Studio serves
 * the package with, or under Bun, within a time and, under Node.js, a heap of its own, so what grows without a bound
 * ends the child and not the test run.
 */
import { buildSync } from "esbuild";

export interface ChildLimits {
  readonly heapMiB: number;
  readonly timeoutMs: number;
}

export type Runtime = "node" | "bun";

function command(runtime: Runtime, { heapMiB }: ChildLimits): readonly string[] {
  // Bun has no bound of its heap: told of a small machine, it collects as if it had one.
  if (runtime === "bun") return [process.execPath, "run", "-"];
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  return [node, `--max-old-space-size=${heapMiB}`, "--input-type=module", "-"];
}

/** What the module at `file` printed as JSON, run with `args` after its name. */
export async function runIn(
  runtime: Runtime,
  file: string,
  args: readonly string[],
  limits: ChildLimits,
): Promise<unknown> {
  const bundled = buildSync({ entryPoints: [file], bundle: true, platform: "node", format: "esm", write: false });
  const child = Bun.spawn([...command(runtime, limits), ...args], {
    env: { ...process.env, BUN_JSC_forceRAMSize: String(limits.heapMiB * 1_048_576) },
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
