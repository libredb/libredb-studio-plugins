/**
 * The package's live check, by hand:
 *   bun run live:databricks
 *
 * It first runs scripted-checks.ts under Bun and under Node.js against this package's own scripted server, which needs
 * nothing and says nothing about Databricks.
 *
 * With DATABRICKS_LIVE_HOST, DATABRICKS_LIVE_WAREHOUSE and DATABRICKS_LIVE_TOKEN set (and
 * DATABRICKS_LIVE_CLIENT_ID and DATABRICKS_LIVE_CLIENT_SECRET, for a service principal) it then asks Databricks what
 * only Databricks can answer (service-checks.ts), once a "yes" was typed: that part starts the warehouse, which is
 * billed until it stops by itself. The names are not those of Databricks' own tools, so a shell set up for them starts
 * nothing. Every line of the checks goes through plain-output.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { readConnectionOptions } from "../../src/connection-options";
import { READ_FUNCTIONS, REFUSED_FUNCTIONS } from "../../src/read-functions";
import { PRINCIPAL_FIELDS, TOKEN_FIELDS } from "../helpers/credentials";
import { fakeDatabricks } from "../helpers/fake-databricks";
import { NUMBERS } from "../helpers/statements";
import { ENDS } from "./calls";
import { plainLines } from "./plain-output";

const NEEDED = ["HOST", "WAREHOUSE", "TOKEN"] as const;
const setting = (name: string): string => process.env[`DATABRICKS_LIVE_${name}`] ?? "";
const given = NEEDED.filter((name) => setting(name) !== "");
if (given.length > 0 && given.length < NEEDED.length) {
  throw new Error(
    `The check on Databricks needs each of ${NEEDED.map((name) => `DATABRICKS_LIVE_${name}`).join(", ")}`,
  );
}
const secrets = [...NEEDED, "CLIENT_ID", "CLIENT_SECRET"].map(setting).filter(Boolean);

const scratch = mkdtempSync(join(tmpdir(), "databricks-live-"));
let failed = false;

/** Runs a file of checks under one runtime and prints what it says without what names a workspace. */
async function check(runtime: string, file: string, facts: object, timeout: number): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify(facts), { mode: 0o600 });
  const show = async (output: ReadableStream<Uint8Array>): Promise<void> => {
    for await (const line of plainLines(output, secrets)) console.log(line);
  };
  const child = Bun.spawn([runtime, join(import.meta.dir, file), input], { stdout: "pipe", stderr: "pipe", timeout });
  // A signal, as the time that runs out, is the checks' to answer: they stop what they started, and this waits for it.
  let ended = false;
  const passed = ENDS.map((signal) => {
    const pass = (): void => {
      ended = true;
      child.kill(signal);
    };
    process.on(signal, pass);
    return () => process.off(signal, pass);
  });
  const [exitCode] = await Promise.all([child.exited, show(child.stdout), show(child.stderr)]);
  for (const letGo of passed) letGo();
  if (ended) throw new Error("The checks were ended by a signal");
  if (exitCode !== 0) failed = true;
}

async function onScriptedServer(): Promise<void> {
  const provider = join(scratch, "provider.mjs");
  await build({
    absWorkingDir: resolve(import.meta.dir, "../.."),
    entryPoints: ["src/provider.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: provider,
  });
  const orders = { name: "orders", table_type: "MANAGED", columns: [{ name: "id", type_text: "bigint", position: 0 }] };
  const server = await fakeDatabricks({
    warehouse: { state: "STOPPED" },
    catalogs: { main: { schemas: { sales: { tables: [orders] } } } },
    script: (sql) => {
      if (sql.includes("long")) return { ms: 60_000 };
      if (sql.includes("nosuch")) {
        return { end: "FAILED", sqlState: "42P01", error: { error_code: "BAD_REQUEST", message: "no table nosuch" } };
      }
      const columns = NUMBERS.map((column) => ({ ...column, type_name: "LONG" }));
      return { columns, chunks: [[["1"], ["2"]], [["9007199254740993"]]] };
    },
  });
  const connections = { "a personal access token": TOKEN_FIELDS, "a service principal": PRINCIPAL_FIELDS };
  try {
    for (const runtime of [process.execPath, "node"]) {
      // oxlint-disable-next-line no-await-in-loop -- one runtime after the other.
      await check(runtime, "scripted-checks.ts", { provider, port: server.port, connections }, 60_000);
    }
    const left = server.states().filter((state) => state === "RUNNING" || state === "PENDING");
    if (left.length > 0) failed = true;
    console.log(
      `${left.length === 0 ? "ok  " : "FAIL"} statements still running on the scripted server: ${left.length}`,
    );
  } finally {
    await server.close();
  }
}

async function onDatabricks(): Promise<void> {
  const connection = { host: setting("HOST"), warehouse: setting("WAREHOUSE"), password: setting("TOKEN") };
  // Read as the package reads it, so that no token goes to a host that is not Databricks'.
  const { origin, warehouseId, workspaceId } = readConnectionOptions({ connection });
  if (workspaceId !== undefined) throw new Error("Give the workspace's own address, without a ?o= behind it");
  const [user, password] = [setting("CLIENT_ID"), setting("CLIENT_SECRET")];
  console.log(`
On Databricks: about 40 statements, which start this warehouse and run for up to 5 minutes once it runs. Then it goes on
until it stops by itself. All of that time is billed, or taken from the day's quota of a Free Edition. With a service
principal one of them would create an empty schema: it is sent with a token for reads alone, and dropped if it ran.`);
  if (prompt('Type "yes" to go on:') !== "yes") return console.log("     not run");
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const facts = {
    bundle: join(scratch, "out", "dist", "index.mjs"),
    host: origin.host,
    warehouseId,
    connection,
    ...(user === "" || password === "" ? {} : { principal: { ...connection, authMethod: "oauth", user, password } }),
    functions: [...READ_FUNCTIONS, ...REFUSED_FUNCTIONS.keys()],
  };
  return check("node", "service-checks.ts", facts, 900_000);
}

try {
  await onScriptedServer();
  if (given.length > 0) await onDatabricks();
  else console.log("     on Databricks: not run, DATABRICKS_LIVE_HOST is not set");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
