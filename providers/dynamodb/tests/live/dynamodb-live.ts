/**
 * The package against real servers: builds the package, then starts DynamoDB Local and ScyllaDB one after the other
 * (stack.ts), fills each (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under
 * Node.js. It removes its containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, and takes about three minutes. Run it from the package:
 *   bun run live:dynamodb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts).
 *
 * With DYNAMODB_LIVE_AWS=1 it then runs the checks that only read against AWS, with the keys the caller set in
 * AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN where there is one, and AWS_REGION. It creates and writes
 * nothing there, prints no key, and hands them to the checks through the environment alone. AWS bills the reads.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { startServer, stopServers } from "./stack";

const onAws = process.env.DYNAMODB_LIVE_AWS === "1";
for (const name of onAws ? ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"] : []) {
  if ((process.env[name] ?? "") === "") throw new Error(`DYNAMODB_LIVE_AWS=1 needs ${name}`);
}

const scratch = mkdtempSync(join(tmpdir(), "dynamodb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: string, facts: object): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, server, ...facts }), { mode: 0o600 });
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
  for (const name of ["local", "scylla"] as const) {
    /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
    const server = await startServer(name);
    const seeded = await seed(server);
    if (process.argv.includes("--capture")) await capture(server, seeded);
    await check(name, { port: server.port, keys: server.keys, ...seeded });
    stopServers();
    /* oxlint-enable no-await-in-loop */
  }
  if (onAws) await check("aws", {});
} finally {
  stopServers();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
