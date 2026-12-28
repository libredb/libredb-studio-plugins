/**
 * The package against real servers: builds the package, then starts each tested version of Solr as a SolrCloud and as a
 * standalone server, one after the other (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the
 * built bundle under Bun and under Node.js. It removes its container at the end, also after a failure, and exits with 1
 * when a check failed.
 *
 * It needs Docker with 2 CPUs and 3 GB for a container, and `node` on the path. Run it from the package:
 *   bun run live:solr
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { PRODUCTS, seed } from "./seed";
import { type Server, startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "solr-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: Server): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, products: PRODUCTS, ...server }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 180_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const version of VERSIONS) {
    for (const mode of ["cloud", "standalone"] as const) {
      /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
      const server = await startServer(version, mode);
      await seed(server);
      if (process.argv.includes("--capture")) await capture(server);
      await check(server);
      stopServer();
      /* oxlint-enable no-await-in-loop */
    }
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
