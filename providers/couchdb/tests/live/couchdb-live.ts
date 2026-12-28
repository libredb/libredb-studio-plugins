/**
 * The package against real servers: builds the package, then starts CouchDB in each version the manifest names as one
 * node, and the newest as three (stack.ts), fills each (seed.ts) and runs the checks of live-checks.ts on the built
 * bundle under Bun and under Node.js. It removes its containers at the end, also after a failure, and exits with 1 when
 * a check failed.
 *
 * It needs Docker and `node` on the path, and takes about two minutes. Run it from the package:
 *   bun run live:couchdb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else.
 * With COUCHDB_LIVE_LARGE=1 it also reads a database of 300,000 documents to its end on each single node.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { startServer, stopNode, stopServers, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "couchdb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes, or under Bun alone. */
async function check(facts: object, runtimes = [process.execPath, "node"]): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, ...facts }), { mode: 0o600 });
  for (const runtime of runtimes) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 300_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  /* oxlint-disable no-await-in-loop -- one stack at a time, so their memory is never held together. */
  for (const version of VERSIONS) {
    const server = await startServer(version, 1);
    const seeded = await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server, seeded);
    if (!captureOnly) await check({ ...server, ...seeded, large: process.env.COUCHDB_LIVE_LARGE === "1" });
  }
  /* oxlint-enable no-await-in-loop */
  if (!captureOnly) {
    const cluster = await startServer(VERSIONS.at(-1) as string, 3);
    const seeded = await seed(cluster);
    await check({ ...cluster, ...seeded });
    stopNode(2);
    stopNode(3);
    await check({ ...cluster, ...seeded, stopped: 2 });
  }
} finally {
  stopServers();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
