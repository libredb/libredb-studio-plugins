/**
 * The package against real servers: for each release it starts the servers of stack.ts, plants the nodes of seed.ts,
 * builds the package, and runs the checks of checks.ts on the built bundle under Bun and under Node.js. It removes its
 * containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 2 CPUs and 2.1 GB, and takes about four minutes for each release.
 * Run it from the package:
 *   bun run live:zookeeper                       every release of the manifest
 *   bun run live:zookeeper -- 3.10.0             one of them
 *   bun run live:zookeeper -- 3.10.0 --large     with a level of 400,000 nodes
 *   bun run live:zookeeper -- 3.10.0 --ensemble  an ensemble of three in the place of the single servers
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { startEnsemble, startStack, stopStack, VERSIONS } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const [large, ensemble] = [process.argv.includes("--large") ? 400_000 : 0, process.argv.includes("--ensemble")];
const scratch = mkdtempSync(join(tmpdir(), "zookeeper-live-"));
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopStack();
  process.exit(130);
});

async function runChecks(name: string, servers: object): Promise<void> {
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const checks = join(scratch, `${name}.mjs`);
  const entry = join(import.meta.dir, `${name}.ts`);
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: checks });
  const input = join(scratch, "input.json");
  const bundle = join(scratch, "out", "dist", "index.mjs");
  writeFileSync(input, JSON.stringify({ bundle, large, ...servers }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 400_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

async function runRelease(version: string): Promise<void> {
  const dir = join(scratch, version);
  mkdirSync(dir);
  if (ensemble) return runChecks("ensemble", await startEnsemble(version, dir));
  const stack = await startStack(version, dir);
  const holder = await seed(stack.ports.main, stack.passwords.ann, large);
  if (process.argv.includes("--capture")) await capture(version, stack.ports.main);
  await runChecks("checks", stack);
  await holder.close();
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const version of asked.length === 0 ? VERSIONS : asked) {
    // oxlint-disable-next-line no-await-in-loop -- one release at a time.
    await runRelease(version);
    stopStack();
  }
} finally {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
