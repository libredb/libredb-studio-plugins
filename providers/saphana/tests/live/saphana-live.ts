/**
 * The package against a real server: starts SAP HANA, express edition, in a container of its own (server.ts), builds
 * the package, and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js. It removes its
 * container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, `node` on the path, 14 GB of free memory and the developer's word on SAP's licence:
 *   SAP_HANA_EXPRESS_LICENSE=accept bun providers/saphana/tests/live/saphana-live.ts
 * With `--capture` it also writes the answers the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { startServer, stopServer } from "./server";

const { values } = parseArgs({ options: { capture: { type: "boolean" } } });
const scratch = mkdtempSync(join(tmpdir(), "saphana-live-"));
let failed = false;

function clean(): void {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  clean();
  process.exit(130);
});

try {
  const server = await startServer();
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  if (values.capture === true) await capture(server);
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ ...server, bundle: join(scratch, "out", "dist", "index.mjs") }), {
    mode: 0o600,
  });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 600_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
