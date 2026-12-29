/**
 * The package's live check. It builds the package, starts Google's Spanner emulator and runs the checks of
 * live-checks.ts on the built bundle under Bun and under Node.js, in both dialects. An emulator holds no rights, heeds
 * no cancel and has no statistics, so what passes here says nothing of those on Google Cloud. The container is removed
 * at the end, also after a failure, and the check exits with 1 when one failed.
 *
 * It needs Docker and `node` on the path, and takes about six minutes. Run it from the package:
 *   bun run live:spanner
 *
 * With SPANNER_LIVE_PROJECT, SPANNER_LIVE_INSTANCE, SPANNER_LIVE_DATABASE, SPANNER_LIVE_DATABASE_PG and
 * SPANNER_LIVE_KEY_FILE set it then asks Google Cloud Spanner what only Spanner can answer (service-checks.ts), after
 * it said what it will do and was answered "yes". It makes tables whose names begin with libredb_live_ in the two
 * databases and drops them, and takes about 20 minutes. An instance is billed for the time it exists, whether this runs
 * or not. It prints no project, no name, no key and no word of the server's: every line goes through plain-output.ts too.
 *
 * Ctrl-C ends it in order (live-run.ts): what runs is stopped, the tables are dropped and the container is removed.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { DATABASES, INSTANCE, PROJECT, startEmulator, stopEmulator } from "./emulator";
import { LiveRun } from "./live-run";
import { LEFT } from "./made";

const NAMES = ["PROJECT", "INSTANCE", "DATABASE", "DATABASE_PG", "KEY_FILE"].map((name) => `SPANNER_LIVE_${name}`);
const [project = "", instance = "", database = "", databasePg = "", keyFile = ""] = NAMES.map(
  (name) => process.env[name] ?? "",
);
const given = NAMES.filter((name) => (process.env[name] ?? "") !== "");
if (given.length > 0 && given.length < NAMES.length) {
  throw new Error(`The check on Google Cloud needs each of ${NAMES.join(", ")}`);
}
const EMULATOR_MS = 420_000;
const SERVICE_MS = 5_400_000;
/** A drop waits for the changes of the schema before it. */
const CLEAN_MS = 600_000;

const live = new LiveRun(stopEmulator);

async function asked(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    // An input that ends without a line is no "yes".
    const ended = new Promise<string>((resolve) => void lines.once("close", () => resolve("")));
    return await Promise.race([lines.question(question, { signal: live.stopping }), ended]);
  } finally {
    lines.close();
  }
}

/** The texts of the key's file, or a refusal that repeats none of them. */
function textsOf(key: string): string[] {
  let read: unknown;
  try {
    read = JSON.parse(key);
  } catch {
    throw new Error("SPANNER_LIVE_KEY_FILE names a file that holds no JSON");
  }
  return Object.values(read as object).filter((value) => typeof value === "string" && value.length > 7);
}

async function onService(): Promise<void> {
  console.log(`
Google Cloud Spanner: about 20 minutes. The instance is billed for the time it exists, whether this runs or not, so what
costs is an instance that is kept for it; a statement costs nothing of its own. This makes tables called libredb_live_*
in the two databases, runs statements of some minutes that use the instance's capacity, and drops the tables.`);
  if ((await asked('Type "yes" to go on: ')) !== "yes") return console.log("not run");
  const password = readFileSync(keyFile, "utf8");
  await live.check({
    runtime: "node",
    file: "service-checks.ts",
    facts: { connection: { project, instance, password }, databases: { spanner: database, spannerpg: databasePg } },
    secrets: [project, instance, database, databasePg, keyFile, password, ...textsOf(password)],
    ms: SERVICE_MS,
    cleans: { ms: CLEAN_MS, left: LEFT },
  });
}

process.exitCode = await live.run(async () => {
  console.log("Google's Spanner emulator; it says nothing about rights, cancels and statistics on Google Cloud");
  for (const runtime of [process.execPath, "node"]) {
    live.stopping.throwIfAborted();
    // oxlint-disable-next-line no-await-in-loop -- one runtime after the other, each on a new emulator.
    const { grpc, rest } = await startEmulator();
    const connection = { project: PROJECT, instance: INSTANCE, authMethod: "emulator", host: "127.0.0.1" };
    const facts = { connection, databases: DATABASES, grpc, rest };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await live.check({ runtime, file: "live-checks.ts", facts, ms: EMULATOR_MS });
    stopEmulator();
  }
  if (given.length > 0) await onService();
  else console.log(`\nGoogle Cloud Spanner: not run (${NAMES.join(", ")} are not set)`);
});
