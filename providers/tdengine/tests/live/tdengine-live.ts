/**
 * The package against real servers: builds the package, then starts TDengine in each version the manifest names, one
 * after the other (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and
 * under Node.js. It removes its container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, downloads about 230 MB the first time, and takes about fifteen minutes. Run it
 * from the package:
 *   bun run live:tdengine
 * With `-- --capture-only` it writes the fixtures the tests replay (captures.ts) and does nothing else.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { fillLarge, type Server, startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "tdengine-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(facts: Server): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, ...facts }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 540_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
  for (const version of VERSIONS) {
    const started = await startServer(version);
    // With the delivered password still, since the tool takes one on its command line.
    if (!captureOnly) fillLarge(started);
    const server = await seed(started);
    if (captureOnly) await capture(server);
    else await check(server);
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
