/**
 * The package against real servers: starts CUBRID 11.4 and then 11.2 in a container of its own (server.ts), builds the
 * package, and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js. It removes its
 * container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, `node` on the path, one CPU and 2 GB of memory for the server:
 *   bun providers/cubrid/tests/live/cubrid-live.ts
 * With `--release 11.4` it takes that one alone, and with `--capture` it also writes the answers the tests replay.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPackage } from "../../build-steps.mjs";
import { opened } from "../helpers/served";
import { capture } from "./captures";
import { OWNER, routinesOf, seedOf } from "./seed";
import { type Release, RELEASES, startServer, stopServer } from "./server";

const { values } = parseArgs({ options: { capture: { type: "boolean" }, release: { type: "string" } } });
const scratch = mkdtempSync(join(tmpdir(), "cubrid-live-"));
let failed = false;

function clean(): void {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
// An interrupted run leaves no server behind.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => {
    clean();
    process.exit(code);
  });
}

async function checkRelease(release: Release): Promise<void> {
  const server = await startServer(release);
  for (const [user, password, statements] of [
    ["dba", "", seedOf(server.passwords)],
    ["shop", server.passwords.shop, routinesOf(release)],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    const on = await opened(server.port, { connection: { database: server.database, user, password } });
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    for (const statement of statements) await on.execute(statement);
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    await on.close();
  }
  if (values.capture === true) await capture(server);
  const input = join(scratch, "input.json");
  const bundle = join(scratch, "out", "dist", "index.mjs");
  writeFileSync(input, JSON.stringify({ ...server, owner: OWNER, bundle }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 600_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const releases = Object.keys(RELEASES) as Release[];
  for (const release of releases.filter((each) => values.release === undefined || values.release === each)) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time.
    await checkRelease(release).finally(stopServer);
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
