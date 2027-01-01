/**
 * The package against real servers: it starts each server the manifest names as tested (stack.ts), with the directory of
 * seed.ts, builds the package, and runs the checks of checks.ts on the built bundle under Bun and under Node.js. It
 * removes its containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, 2 CPUs and 2 GB, and takes a few minutes for each server.
 * Run it from the package:
 *   bun run live:ldap                            every server of the manifest
 *   bun run live:ldap -- "OpenLDAP 2.6.15"       one of them
 *   bun run live:ldap -- "OpenLDAP 2.6.15" --large   with a level of 100,000 entries and entries that are very large
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { SERVERS, startStack, stopStack } from "./stack";

const asked = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const large = process.argv.includes("--large") ? 100_000 : 0;
const scratch = mkdtempSync(join(tmpdir(), "ldap-live-"));
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
  process.exit(130);
});

async function runServer(name: string): Promise<void> {
  const dir = join(scratch, name.replaceAll(" ", "-"));
  mkdirSync(dir);
  const stack = await startStack(name, dir, large);
  const input = join(scratch, "input.json");
  const bundle = join(scratch, "out", "dist", "index.mjs");
  writeFileSync(input, JSON.stringify({ bundle, ...stack }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const checks = [runtime, join(scratch, "checks.mjs"), input];
    const child = Bun.spawn(checks, { stdout: "inherit", stderr: "inherit", timeout: 600_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const entry = join(import.meta.dir, "checks.ts");
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: join(scratch, "checks.mjs"),
  });
  for (const name of asked.length === 0 ? SERVERS : asked) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time.
    await runServer(name);
    stopStack();
  }
} finally {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
