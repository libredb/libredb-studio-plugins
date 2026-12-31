/**
 * The package against a real server: starts Exasol's free single-node edition in a container of its own (server.ts),
 * builds the package, and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js. It removes
 * its container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, `node` and `openssl` on the path, 3,500 MB of free memory and the developer's word on Exasol's terms:
 *   bun providers/exasol/tests/live/exasol-live.ts --accept-exasol-terms
 * `--container <name>` gives the container and its network another name.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPackage } from "../../build-steps.mjs";
import { startServer, stopServer, TERMS } from "./server";

const { values } = parseArgs({
  options: {
    "accept-exasol-terms": { type: "boolean" },
    container: { type: "string", default: `libredb-exasol-live-${process.pid}` },
  },
});

async function run(name: string): Promise<boolean> {
  const scratch = mkdtempSync(join(tmpdir(), "exasol-live-"));
  const clean = (): void => {
    stopServer(name);
    rmSync(scratch, { recursive: true, force: true });
  };
  // An interrupted run leaves no server behind.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      clean();
      process.exit(130);
    });
  }
  let passed = true;
  try {
    const server = await startServer(name);
    await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
    const input = join(scratch, "input.json");
    writeFileSync(input, JSON.stringify({ ...server, bundle: join(scratch, "out", "dist", "index.mjs") }), {
      mode: 0o600,
    });
    for (const runtime of [process.execPath, "node"]) {
      const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
        stdout: "inherit",
        stderr: "inherit",
        timeout: 900_000,
      });
      // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
      if ((await child.exited) !== 0) passed = false;
    }
  } finally {
    clean();
  }
  return passed;
}

if (values["accept-exasol-terms"] === true) process.exitCode = (await run(values.container)) ? 0 : 1;
else {
  console.log(TERMS);
  process.exitCode = 1;
}
