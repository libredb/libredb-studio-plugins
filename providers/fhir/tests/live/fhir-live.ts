/**
 * The package against real servers: builds the package, then starts HAPI FHIR as a server of each of three versions of
 * the standard, Blaze and Medplum, one after the other (stack.ts), fills each (seed.ts) and runs the checks of
 * live-checks.ts on the built bundle under Bun and under Node.js. It removes its containers at the end, also after a
 * failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 3 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:fhir
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --mode=<mode>` it runs a
 * part of it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { PULSES, seed } from "./seed";
import { MODES, startServer, stopServer } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "fhir-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const wanted = process.argv.find((each) => each.startsWith("--mode="))?.slice("--mode=".length);
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: object): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ ...server, bundle, pulses: PULSES }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 400_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const mode of MODES.filter((each) => wanted === undefined || each === wanted)) {
    /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
    const server = await startServer(mode);
    const ids = await seed(server);
    if (process.argv.includes("--capture")) await capture(server, ids);
    await check({ ...server, ids });
    stopServer();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
