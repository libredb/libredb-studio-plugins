/**
 * The package against real servers: builds the package, then starts GreptimeDB in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js.
 * It removes its container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, and takes about five minutes. Run it from the package:
 *   bun run live:greptimedb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. GREPTIMEDB_LIVE_STOPS is how often each kind of statement is stopped in each order, 3 unless given, and
 * GREPTIMEDB_LIVE_VERSION names the one version to run.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { EFFECTS, READS } from "../../src/functions";
import { capture } from "./captures";
import { READ_KINDS, WRITE_KINDS } from "./kinds";
import { seed } from "./seed";
import { startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "greptimedb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const stops = Number(process.env.GREPTIMEDB_LIVE_STOPS ?? 3);
let failed = VERSIONS.length === 0;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  /* oxlint-disable no-await-in-loop -- one server and one runtime at a time, so their memory is never held together. */
  for (const version of VERSIONS) {
    const server = await startServer(version);
    await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server);
    if (captureOnly) continue;
    const input = join(scratch, "input.json");
    const kinds = { reads: READ_KINDS, writes: WRITE_KINDS, acting: [...EFFECTS], reading: [...READS] };
    const checks = { bundle, ...server, stops, ...kinds };
    writeFileSync(input, JSON.stringify(checks), { mode: 0o600 });
    for (const runtime of [process.execPath, "node"]) {
      const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
        stdout: "inherit",
        stderr: "inherit",
        timeout: 1_800_000,
      });
      if ((await child.exited) !== 0) failed = true;
    }
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
