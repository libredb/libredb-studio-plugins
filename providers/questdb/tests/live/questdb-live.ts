/**
 * The package against real servers: builds the package, then starts QuestDB in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js.
 * It removes its container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, and takes about five minutes. Run it from the package:
 *   bun run live:questdb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. QUESTDB_LIVE_STOPS is how often each kind of statement is stopped in each order, 3 unless given.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { KINDS } from "./kinds";
import { seed } from "./seed";
import { startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "questdb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const stops = Number(process.env.QUESTDB_LIVE_STOPS ?? 3);
let failed = false;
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
    const { liveViews } = await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server, liveViews);
    if (captureOnly) continue;
    const input = join(scratch, "input.json");
    writeFileSync(input, JSON.stringify({ bundle, ...server, liveViews, stops, kinds: KINDS }), { mode: 0o600 });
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
