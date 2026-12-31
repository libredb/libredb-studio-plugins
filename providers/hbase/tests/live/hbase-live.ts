/**
 * The package against real servers: for each release it builds the image of image/, starts it as stack.ts says, plants
 * the data of seed.ts, builds the package, and runs the checks of checks.ts on the built bundle under Bun and under
 * Node.js. It removes its container and its image at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with BuildKit, openssl and `node` on the path, 3 CPUs and 4 GB, takes some three minutes for each
 * release, and loads an archive of some 350 MB for each once (archives.ts).
 * Run it from the package:
 *   bun run live:hbase                every release of the manifest
 *   bun run live:hbase -- 3.0.1       one of them
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { VERSIONS } from "./archives";
import { capture } from "./captures";
import { seed } from "./seed";
import { startStack, stopStack } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const scratch = mkdtempSync(join(tmpdir(), "hbase-live-"));
let failed = false;

function clean(): void {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
// A run that is stopped leaves no server behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    clean();
    process.exit(130);
  });
}

async function runRelease(version: string): Promise<void> {
  const dir = join(scratch, version);
  mkdirSync(dir);
  const stack = await startStack(version, dir, async (server) => {
    await seed(server);
    if (process.argv.includes("--capture")) await capture(version, server);
  });
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const checks = join(scratch, "checks.mjs");
  const entry = join(import.meta.dir, "checks.ts");
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: checks });
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle: join(scratch, "out", "dist", "index.mjs"), ...stack }));
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 300_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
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
