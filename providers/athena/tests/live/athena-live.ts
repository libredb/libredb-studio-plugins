/**
 * The package's live check. It builds the package, starts MiniStack, fills it with one table over files, and runs the
 * checks of live-checks.ts on the built bundle under Bun and under Node.js, then raw-answers.ts. MiniStack is a
 * stand-in for Athena's API: it runs DuckDB's SQL, checks no signature and keeps no idempotency token, so what passes here says nothing about
 * Amazon Athena. The container is removed at the end, also after a failure, and the check exits with 1 when one failed.
 *
 * It needs Docker and `node` on the path, and takes about two minutes. Run it from the package:
 *   bun run live:athena
 *
 * With ATHENA_HOST, ATHENA_ACCESS_KEY_ID, ATHENA_SECRET_ACCESS_KEY, ATHENA_WORKGROUP and ATHENA_DATABASE set (and
 * ATHENA_SESSION_TOKEN and ATHENA_OUTPUT_LOCATION where they are needed) it then asks Amazon Athena what only Athena
 * can answer, and prints its answers as they came. Every statement there reads nothing of a table, but Athena writes
 * each result to S3. It creates and drops nothing, sends no statement where the workgroup has no scan limit, and prints
 * no address, account or key: every line of the checks goes through plain-output.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { plainLines } from "./plain-output";
import { startServer, stopServer } from "./stack";

const AWS = ["ATHENA_HOST", "ATHENA_ACCESS_KEY_ID", "ATHENA_SECRET_ACCESS_KEY", "ATHENA_WORKGROUP", "ATHENA_DATABASE"];
const given = AWS.filter((name) => (process.env[name] ?? "") !== "");
if (given.length > 0 && given.length < AWS.length) {
  throw new Error(`The check on AWS needs each of ${AWS.join(", ")}`);
}

/** What no line may show, whatever holds it. */
const secrets = [...AWS.slice(0, 3), "ATHENA_SESSION_TOKEN"].map((name) => process.env[name] ?? "").filter(Boolean);

const scratch = mkdtempSync(join(tmpdir(), "athena-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;

// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Prints a child's output line by line, without what names an account. */
async function show(output: ReadableStream<Uint8Array>): Promise<void> {
  for await (const line of plainLines(output, secrets)) console.log(line);
}

/** Runs the checks on one server under one runtime. */
async function check(runtime: string, facts: object, file = "live-checks.ts"): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, ...facts }), { mode: 0o600 });
  const child = Bun.spawn([runtime, join(import.meta.dir, file), input], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 180_000,
  });
  const [exitCode] = await Promise.all([child.exited, show(child.stdout), show(child.stderr)]);
  if (exitCode !== 0) failed = true;
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const port = await startServer();
  console.log("MiniStack, a stand-in; says nothing about Amazon Athena");
  await check(process.execPath, { port });
  await check("node", { port });
  await check(process.execPath, { port }, "raw-answers.ts");
  stopServer();
  if (given.length > 0) {
    await check("node", {});
    await check(process.execPath, {}, "raw-answers.ts");
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
