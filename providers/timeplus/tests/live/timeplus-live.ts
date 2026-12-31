/**
 * The package against real servers: builds the package, then starts Proton in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js,
 * and then those of TLS on a server that speaks it. It removes its container at the end, also after a failure, and
 * exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, and takes about fifteen minutes. Run it from the package:
 *   bun run live:timeplus
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. TIMEPLUS_LIVE_STOPS is how often each kind of statement is stopped in each order, 5 unless given.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { makeTlsMaterial } from "../helpers/tls-material";
import { capture } from "./captures";
import { EVERYDAY } from "./everyday";
import { MANY_ROWS, seed } from "./seed";
import { type Server, startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "timeplus-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const stops = Number(process.env.TIMEPLUS_LIVE_STOPS ?? 5);
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on `server` under both runtimes, one after the other, so their memory is never held together. */
async function checked(server: Server, tls?: { readonly ca: string; readonly otherCa: string }): Promise<void> {
  const file = join(scratch, "input.json");
  const input = { bundle, ...server, stops, everyday: EVERYDAY, manyRows: MANY_ROWS, tls };
  writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), file], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 1_800_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const { ca, otherCa, server: certificate } = makeTlsMaterial();
  /* oxlint-disable no-await-in-loop -- one server at a time. */
  for (const version of VERSIONS) {
    const server = await startServer(version);
    await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server);
    if (captureOnly) continue;
    await checked(server);
    await checked(await startServer(version, { ...certificate, ca }), { ca, otherCa });
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
