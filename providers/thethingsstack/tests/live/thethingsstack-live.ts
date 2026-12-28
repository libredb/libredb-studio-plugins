/**
 * The package against a real server: starts The Things Stack in containers of its own (stack.ts), fills it and sends
 * it radio traffic (seed.ts), builds the package, and runs the checks of live-checks.ts on the built bundle under Bun
 * and under Node.js. It removes its containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, and takes about two minutes. Run it from the package:
 *   bun run live:thethingsstack
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { MANY_DEVICES, seed } from "./seed";
import { startStack, stopStack } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "thethingsstack-live-"));
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopStack();
  process.exit(130);
});
try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const stack = await startStack();
  const seeded = await seed(stack);
  if (process.argv.includes("--capture")) await capture(stack, seeded);
  const input = join(scratch, "input.json");
  const { httpPort, httpsPort, ca, otherCa } = stack;
  const bundle = join(scratch, "out", "dist", "index.mjs");
  const facts = { bundle, httpPort, httpsPort, ca, otherCa, ...seeded, manyDevices: MANY_DEVICES };
  writeFileSync(input, JSON.stringify(facts), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    // Not `spawnSync`: the simulated gateway of this process stays connected while the checks run.
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 120_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
} finally {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
