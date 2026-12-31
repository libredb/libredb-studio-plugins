/**
 * The package against real servers: for each release it starts the servers of stack.ts, plants the data of seed.ts,
 * builds the package, and runs the checks of checks.ts on the built bundle under Bun and under Node.js. It removes its
 * containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 3 CPUs and 2 GB, and takes about a minute for each release.
 * Run it from the package:
 *   bun run live:rqlite                       every release of the manifest
 *   bun run live:rqlite -- 10.11.1            one of them
 *   bun run live:rqlite -- 10.11.1 --large    with 10,000 more tables and 300,000 more rows
 *   bun run live:rqlite -- 10.11.1 --cluster  a cluster of three nodes in the place of the single ones
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { nodeAt } from "./node";
import { seed } from "./seed";
import { startCluster, startStack, stopStack, VERSIONS } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const [large, clustered] = [process.argv.includes("--large"), process.argv.includes("--cluster")];
const scratch = mkdtempSync(join(tmpdir(), "rqlite-live-"));
let failed = false;

function clean(): void {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
// A run that is stopped leaves no server and no password behind.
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
    // Each runtime has servers of its own, so neither meets what the other did.
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time.
    writeFileSync(input, JSON.stringify({ bundle, large, ...(await start()) }), { mode: 0o600 });
    const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 300_000 });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if ((await child.exited) !== 0) failed = true;
  }
}

async function runRelease(version: string): Promise<void> {
  if (clustered) return runChecks("cluster", () => startCluster(version));
  let run = 0;
  await runChecks("checks", async () => {
    run += 1;
    const dir = join(scratch, `${version}-${run}`);
    mkdirSync(dir);
    const stack = await startStack(version, dir);
    const [main, open] = [nodeAt(stack.main, stack.passwords.all), nodeAt(stack.open)];
    await seed(main);
    if (run === 1 && process.argv.includes("--capture")) {
      await seed(open);
      await capture(version, open);
    }
    return stack;
  });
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
