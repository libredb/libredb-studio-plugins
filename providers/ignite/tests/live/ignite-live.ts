/**
 * The package against real servers: builds the package, then starts Apache Ignite in each version the manifest names and
 * in each form of stack.ts, one after the other, then a node of Apache Ignite 3 and one of GridGain, and runs the checks
 * of live-checks.ts on the built bundle under Bun and under Node.js. It removes its container at the end, also after a
 * failure, and exits with 1 when a check failed.
 *
 * It needs Docker, `openssl`, `keytool` and `node` on the path. Run it from the package:
 *   bun run live:ignite
 * With `-- --capture-only` it writes the fixtures the tests replay (captures.ts) and does nothing else; with
 * `-- --form=h2` or `-- --version=2.18.0` it runs a part of the checks, and with `-- --version=8.9.41` those
 * on GridGain alone.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { runCorpus } from "./corpus";
import { activate, ask, DELIVERED, seed, seedLarge, seedTypes, sessionOf } from "./seed";
import {
  type Certificates,
  type Form,
  GRIDGAIN,
  type Server,
  startGridGain,
  startServer,
  startVersion3,
  stopServer,
  VERSIONS,
} from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "ignite-live-run-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const flag = (name: string): string | undefined =>
  process.argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);
const FORMS: readonly Form[] = ["h2", "calcite", "calcite-alone", "image", "signed-in", "tls", "client-tls"];
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(facts: object): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ bundle, ...facts }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 540_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

/** Fills a server as its form wants it, and answers what the checks have to know of it. */
async function prepare(server: Server, certificates: Certificates | undefined): Promise<object> {
  const { version, form } = server;
  const tls = certificates && { ca: certificates.ca, cert: certificates.cert, key: certificates.key };
  if (form === "h2" || form === "calcite") {
    const session = await sessionOf(server);
    await seed(session, version !== "2.16.0");
    await seedLarge(session);
    const { wrong, ...counts } = await runCorpus(session, version);
    session.end(new Error("done") as never);
    console.log(
      `${wrong.length === 0 ? "ok  " : "FAIL"} random texts ${JSON.stringify(counts)} ${wrong.slice(0, 20).join("\n")}`,
    );
    if (wrong.length > 0) failed = true;
  }
  return { ...server, ...(tls === undefined ? {} : { tls }), ...(form === "signed-in" ? { signIn: DELIVERED } : {}) };
}

async function checkForm(version: string, form: Form): Promise<void> {
  console.log(`\n== Apache Ignite ${version}, ${form}`);
  const zone = form === "calcite" ? "America/New_York" : "Europe/Rome";
  const { server, certificates } = await startServer(version, form, zone);
  const facts = await prepare(server, certificates);
  if (form !== "signed-in") return check({ ...facts, zone });
  // Once as it is before somebody activates it, and once behind that, with a user of fewer rights beside the first.
  await check({ ...facts, form: "inactive" });
  await activate(server);
  const session = await sessionOf(server, DELIVERED);
  await ask(session, `CREATE USER "reader" WITH PASSWORD 'Read-Pass-1'`);
  session.end(new Error("done") as never);
  return check(facts);
}

try {
  if (process.argv.includes("--capture-only")) await capture();
  else {
    await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
    /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
    for (const version of VERSIONS.toReversed().filter((each) => each === (flag("version") ?? each))) {
      for (const form of FORMS.filter((each) => each === (flag("form") ?? each))) await checkForm(version, form);
    }
    /* oxlint-enable no-await-in-loop */
    if (flag("version") !== GRIDGAIN && (flag("form") ?? "version-3") === "version-3") {
      console.log("\n== Apache Ignite 3");
      await check({ version: "3", form: "version-3", port: await startVersion3() });
    }
    if ((flag("version") ?? GRIDGAIN) === GRIDGAIN && (flag("form") ?? "gridgain") === "gridgain") {
      console.log(`\n== GridGain ${GRIDGAIN}`);
      const server = await startGridGain();
      const session = await sessionOf(server);
      await seedTypes(session);
      session.end(new Error("done") as never);
      await check({ version: GRIDGAIN, form: "gridgain", ...server });
    }
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
