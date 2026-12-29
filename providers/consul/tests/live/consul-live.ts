/**
 * The package against real servers: for each release it starts the servers of stack.ts, plants the data of seed.ts,
 * builds the package, and runs the checks of checks.ts on the built bundle under Bun and under Node.js. It removes its
 * containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 3 CPUs and 2 GB, and takes about a minute for each release.
 * Run it from the package:
 *   bun run live:consul                       every release of the manifest
 *   bun run live:consul -- 2.1.1              one of them
 *   bun run live:consul -- 2.1.1 --large      with a level of 400,000 keys
 *   bun run live:consul -- 2.1.1 --clusters   two datacenters and three servers in the place of the single ones
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { agentAt } from "./agent";
import { capture } from "./captures";
import { seed } from "./seed";
import { startClusters, startStack, stopStack, VERSIONS } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const [large, clusters] = [process.argv.includes("--large") ? 400_000 : 0, process.argv.includes("--clusters")];
const scratch = mkdtempSync(join(tmpdir(), "consul-live-"));
let failed = false;

function clean(): void {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
// A run that is stopped leaves no server and no token behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    clean();
    process.exit(130);
  });
}

/** Runs the checks `name` under both runtimes, on the servers `start` answers for each. */
async function runChecks(name: string, start: () => Promise<object>): Promise<void> {
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const checks = join(scratch, `${name}.mjs`);
  const entry = join(import.meta.dir, `${name}.ts`);
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: checks });
  const input = join(scratch, "input.json");
  const bundle = join(scratch, "out", "dist", "index.mjs");
  for (const runtime of [process.execPath, "node"]) {
    // oxlint-disable-next-line no-await-in-loop -- the servers of one runtime are gone before those of the next.
    writeFileSync(input, JSON.stringify({ bundle, large, ...(await start()) }), { mode: 0o600 });
    const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 300_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

async function runRelease(version: string): Promise<void> {
  // Each runtime has clusters of its own, so neither meets what the other stopped.
  if (clusters) return runChecks("clusters", () => startClusters(version));
  const dir = join(scratch, version);
  mkdirSync(dir);
  const stack = await startStack(version, dir);
  const tokens = await seed(agentAt(stack.main.port, stack.management), large);
  if (process.argv.includes("--capture")) await capture(version, stack.main.port, tokens);
  await runChecks("checks", async () => ({ ...stack, tokens }));
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const version of asked.length === 0 ? VERSIONS : asked) {
    // oxlint-disable-next-line no-await-in-loop -- one release at a time.
    await runRelease(version);
    stopStack();
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
