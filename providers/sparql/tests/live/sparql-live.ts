/**
 * The package against real servers: builds the package, then starts each server the manifest names, one after the
 * other, with a gateway that asks for a sign-in (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on
 * the built bundle under Bun and under Node.js. It removes its containers at the end, also after a failure, and exits
 * with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 2 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:sparql
 * With names behind it, such as `bun run live:sparql Oxigraph`, it runs those servers alone.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { seed, writeSeed } from "./seed";
import { PRODUCTS, restarted, startServer, stopServer } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "sparql-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const data = join(scratch, "data");
const wanted = process.argv.slice(2);
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on a server under one runtime. */
async function check(runtime: string, input: object): Promise<void> {
  const file = join(scratch, "input.json");
  writeFileSync(file, JSON.stringify({ bundle, ...input }), { mode: 0o600 });
  const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), file], {
    stdout: "inherit",
    stderr: "inherit",
    timeout: 420_000,
  });
  if ((await child.exited) !== 0) failed = true;
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const seeded = writeSeed(data);
  for (const product of PRODUCTS) {
    if (wanted.length > 0 && !wanted.includes(product.product)) continue;
    const server = await startServer(product, data);
    await seed(server, data);
    await check(process.execPath, { ...server, ...seeded });
    await check("node", { ...(await restarted(server)), ...seeded });
    stopServer();
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
