/**
 * The package against real servers: builds the package, then starts CrateDB in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js,
 * first on a server whose users have passwords, then on two nodes of which one is stopped. It removes its containers at
 * the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, and takes about ten minutes. Run it from the package:
 *   bun run live:cratedb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. CRATEDB_LIVE_STOPS is how often each kind of statement is stopped in each order, 2 unless given.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { OTHERS, READS } from "./kinds";
import { seed, seedPair } from "./seed";
import { type Server, startPair, startServer, stopSecondNode, stopServers, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "cratedb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const stops = Number(process.env.CRATEDB_LIVE_STOPS ?? 2);
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** Runs the checks of `part` in both runtimes, one after the other. */
async function check(server: Server, part: "server" | "pair"): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, part, ...server, stops, reads: READS, others: OTHERS }), {
    mode: 0o600,
  });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 1_800_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, so their memory is never held together.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  /* oxlint-disable no-await-in-loop -- one server at a time. */
  for (const version of VERSIONS) {
    const server = await startServer(version);
    await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server);
    if (captureOnly) continue;
    await check(server, "server");
    const pair = await startPair(version);
    await seedPair(pair);
    stopSecondNode();
    await check(pair, "pair");
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServers();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
