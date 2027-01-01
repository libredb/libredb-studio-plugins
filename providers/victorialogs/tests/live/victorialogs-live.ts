/**
 * The package against real servers: builds the package, then starts both tested versions of VictoriaLogs, one after the
 * other, each with a second server of low limits, a cluster and a gateway that asks for a sign-in (stack.ts), fills
 * them (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js. It removes its
 * containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 3 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:victorialogs
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { startServers, stopServers, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "victorialogs-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** Runs the checks on the servers under both runtimes. */
async function check(input: object): Promise<void> {
  const file = join(scratch, "input.json");
  writeFileSync(file, JSON.stringify({ bundle, ...input }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), file], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 420_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on the same servers.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const version of VERSIONS) {
    /* oxlint-disable no-await-in-loop -- one version at a time, so their memory is never held together. */
    const servers = await startServers(version, join(scratch, version));
    const seeded = await seed(servers);
    if (process.argv.includes("--capture")) await capture(servers, seeded);
    await check({ ...servers, ...seeded });
    stopServers();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopServers();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
