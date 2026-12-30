/**
 * The package against real servers: for each release it installs and starts the server of stack.ts, plants the data of
 * seed.ts, builds the package, and runs the checks of checks.ts on the built bundle under Bun and under Node.js. It
 * also holds the gate against the server's own SQL parser. It removes what it started at the end, also after a failure,
 * and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 2 CPUs and 2 GB, and about two minutes for each release.
 * Run it from the package:
 *   bun run live:harper                     both releases of the manifest
 *   bun run live:harper -- 5.4.6            one of them
 *   bun run live:harper -- 5.4.6 --keep     keeps the installed server for the next run
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { capture, captureCorpus, holdCorpus } from "./captures";
import { seed } from "./seed";
import { serverAt } from "./server";
import { install, removeInstalls, type Stack, startStack, stopStack, VERSIONS } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const [keeps, captures] = [process.argv.includes("--keep"), process.argv.includes("--capture")];
const scratch = mkdtempSync(join(tmpdir(), "harper-live-"));
let failed = false;

function clean(): void {
  stopStack();
  if (!keeps) removeInstalls();
  rmSync(scratch, { recursive: true, force: true });
}
// A run that is stopped leaves no server and no password behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    clean();
    process.exit(130);
  });
}

const checks = join(scratch, "checks.mjs");

async function startSeeded(version: string, dir: string): Promise<Stack> {
  const stack = await startStack(version, dir);
  await seed(serverAt(stack.port, stack.password), stack.password);
  return stack;
}

/** Writes the fixtures, from a server of its own. */
async function writeFixtures(version: string): Promise<void> {
  const { port, password } = await startSeeded(version, mkdtempSync(join(scratch, "run-")));
  await capture(version, serverAt(port, password));
  captureCorpus(version, 1);
}

/** Runs the checks under `runtime`, on a server of their own. */
async function runChecks(version: string, runtime: string): Promise<void> {
  const dir = mkdtempSync(join(scratch, "run-"));
  const stack = await startSeeded(version, dir);
  if (runtime !== "node") {
    try {
      console.log(`ok      the gate reads as the parser of Harper ${version} does: ${holdCorpus(2)}`);
    } catch (error) {
      console.log(`FAILED  the gate reads as the parser does: ${(error as Error).message}`);
      failed = true;
    }
  }
  const input = join(dir, "input.json");
  writeFileSync(input, JSON.stringify({ bundle: join(scratch, "out", "dist", "index.mjs"), ...stack }), {
    mode: 0o600,
  });
  const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 300_000 });
  if ((await child.exited) !== 0) failed = true;
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const entry = join(import.meta.dir, "checks.ts");
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: checks });
  for (const version of asked.length === 0 ? VERSIONS : asked) {
    install(version);
    // oxlint-disable-next-line no-await-in-loop -- one server at a time.
    if (captures) await writeFixtures(version);
    for (const runtime of [process.execPath, "node"]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time.
      await runChecks(version, runtime);
    }
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
