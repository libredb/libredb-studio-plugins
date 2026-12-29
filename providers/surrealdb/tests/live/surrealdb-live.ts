/**
 * The package against real servers: builds the package, then starts SurrealDB in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js,
 * then those of TLS (tls-checks.ts) on a server with a certificate made for the run. It removes its containers at the
 * end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, and takes about fifteen minutes. Run it from the package:
 *   bun run live:surrealdb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. SURREALDB_LIVE_STOPS is how often each kind of statement is stopped in each order, 20 unless given,
 * SURREALDB_LIVE_VERSION names one version to run alone, and SURREALDB_LIVE_CHECK a word of the checks to run.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { READS, READS_WITH_WORDS, REFUSED } from "../helpers/statements";
import { makeTlsMaterial } from "../helpers/tls-material";
import { capture } from "./captures";
import { ATTEMPTED, LOOKED_AT, seed } from "./seed";
import { startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "surrealdb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const stops = Number(process.env.SURREALDB_LIVE_STOPS ?? 20);
const { SURREALDB_LIVE_VERSION: version, SURREALDB_LIVE_CHECK: word } = process.env;
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

async function checks(file: string, input: object): Promise<void> {
  const path = join(scratch, "input.json");
  writeFileSync(path, JSON.stringify({ bundle, ...input }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, file), path, ...(word === undefined ? [] : [word])], {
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
  for (const each of version === undefined ? VERSIONS : [version]) {
    const server = await startServer(each);
    await seed(server);
    if (captureOnly || process.argv.includes("--capture")) await capture(server);
    if (captureOnly) continue;
    await checks("live-checks.ts", {
      ...server,
      reads: [...READS, ...Object.values(READS_WITH_WORDS)],
      refused: Object.values(REFUSED),
      attempted: ATTEMPTED,
      lookedAt: LOOKED_AT,
      stops,
      records: 1_000_000,
    });
    const material = makeTlsMaterial();
    try {
      // The server runs as a user of its own, which has to read the certificate of this run.
      chmodSync(material.directory, 0o755);
      for (const file of ["server.crt", "server.key"]) chmodSync(join(material.directory, file), 0o644);
      await checks("tls-checks.ts", {
        ...(await startServer(each, { tls: material.directory })),
        ca: material.pem("ca.crt"),
        otherCa: material.pem("other-ca.crt"),
      });
    } finally {
      material.remove();
    }
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
