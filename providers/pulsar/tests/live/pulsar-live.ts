/**
 * The package against real servers: for each release it starts the servers of stack.ts, fills them (Seed.java), builds
 * the package, and runs the checks on the built bundle under Bun and under Node.js, first on a standalone (checks.ts)
 * and then on two brokers with a proxy (pair-checks.ts). It removes its container at the end, also after a failure, and
 * exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 2 CPUs and 2.6 GB for the servers, and about four minutes for each
 * release. Run it from the package:
 *   bun run live:pulsar                 every release of the manifest
 *   bun run live:pulsar -- 5.0.2        one of them
 * With `--capture` it also writes the fixtures the tests replay (captures.ts), with `--no-pair` it leaves out the pair.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { compileSeed, runSeed, startPair, startStandalone, stopStack, VERSIONS } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const scratch = mkdtempSync(path.join(tmpdir(), "pulsar-live-"));
let failed = false;
// An interrupted run leaves no server behind.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => {
    stopStack();
    process.exit(code);
  });
}

/** Runs one module of checks under each runtime, one after the other on the same server. */
async function runChecks(checks: string, name: string, input: object): Promise<void> {
  const file = path.join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, checks, file], { stdout: "inherit", stderr: "inherit", timeout: 400_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const bundle = path.join(scratch, "out", "dist", "index.mjs");
  // Node.js resolves no import of TypeScript without its extension, so each module of checks is one for both runtimes.
  const [alone, pairs] = ["checks", "pair-checks"].map((name) => path.join(scratch, `${name}.mjs`)) as [string, string];
  for (const outfile of [alone, pairs]) {
    const entry = path.join(import.meta.dir, `${path.basename(outfile, ".mjs")}.ts`);
    // oxlint-disable-next-line no-await-in-loop -- two small bundles.
    await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile });
  }
  const classes = path.join(scratch, "classes");
  compileSeed(classes);
  for (const version of asked.length === 0 ? VERSIONS : asked) {
    const dir = path.join(scratch, version);
    mkdirSync(dir);
    // oxlint-disable-next-line no-await-in-loop -- one release at a time.
    const standalone = await startStandalone(version, dir, classes);
    runSeed();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if (process.argv.includes("--capture")) await capture(standalone);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await runChecks(alone, `${version}-alone`, { bundle, ...standalone });
    if (!process.argv.includes("--no-pair")) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const pair = await startPair(version, dir);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await runChecks(pairs, `${version}-pair`, { bundle, version, pair });
    }
    stopStack();
  }
} finally {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
