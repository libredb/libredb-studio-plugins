/**
 * The package's built bundle against real servers, under Bun and under Node.js. It exits with 1 when a check failed.
 *
 * Always: PostgreSQL in a container of its own (server.ts), for the wire protocol alone. PostgreSQL is not Redshift, and
 * nothing that passes there says anything about Redshift. It needs Docker, openssl and `node` on the path:
 *   bun providers/redshift/tests/live/redshift-live.ts
 *
 * Only where REDSHIFT_HOST, REDSHIFT_USER, REDSHIFT_PASSWORD and REDSHIFT_DATABASE are set: Amazon Redshift, in a schema
 * the check makes and drops. REDSHIFT_PORT is 5439 where it is not set. The server's work is billed to its owner. It takes
 * some ten minutes, since it also looks at what Redshift Serverless charges for the health of a connection.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD, startServer, stopServer } from "./server";

const scratch = mkdtempSync(join(tmpdir(), "redshift-live-bundle-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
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

async function check(file: string, input: object, runtimes: readonly string[]): Promise<void> {
  const checks = join(scratch, "checks.mjs");
  // Node.js does not find a module of the check by a name without its ending.
  await build({
    entryPoints: [join(import.meta.dir, file)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: checks,
  });
  for (const runtime of runtimes) {
    const child = Bun.spawn([runtime, checks], {
      stdin: new Blob([JSON.stringify({ bundle, ...input })]),
      stdout: "inherit",
      stderr: "inherit",
      timeout: 1_500_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

const {
  REDSHIFT_HOST: host,
  REDSHIFT_USER: user,
  REDSHIFT_PASSWORD: password,
  REDSHIFT_DATABASE: database,
} = process.env;

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  console.log("PostgreSQL, the wire protocol alone; says nothing about Amazon Redshift");
  await check("protocol-checks.ts", { ...(await startServer()), password: PASSWORD }, [process.execPath, "node"]);
  if (host !== undefined && user !== undefined && password !== undefined && database !== undefined) {
    const port = Number(process.env.REDSHIFT_PORT ?? 5439);
    console.log("Amazon Redshift");
    await check("redshift-checks.ts", { connection: { host, port, user, password, database } }, ["node"]);
  } else {
    console.log(
      "Amazon Redshift: not run, since REDSHIFT_HOST, REDSHIFT_USER, REDSHIFT_PASSWORD or REDSHIFT_DATABASE is not set",
    );
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
