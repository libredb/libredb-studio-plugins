/**
 * The package against real servers: builds the package, then starts Chroma in each release the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js.
 * It removes its container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, and takes about a minute. Run it from the package:
 *   bun run live:chromadb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { startGateway } from "./gateway";
import { LARGE, MANY, seed } from "./seed";
import { type Server, startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "chromadb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: Server): Promise<void> {
  const { stop, ...gateway } = startGateway(server);
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, ...server, gateway, many: MANY, large: LARGE }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 300_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
  stop();
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
  for (const version of VERSIONS) {
    const server = await startServer(version);
    await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server);
    if (!captureOnly) await check(server);
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
