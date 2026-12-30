/**
 * The package's live check, by hand:
 *   bun run live:salesforce
 *
 * It first runs scripted-checks.ts under Bun and under Node.js against this package's own scripted server, which needs
 * nothing and says nothing about Salesforce.
 *
 * With SALESFORCE_LIVE_HOST, SALESFORCE_LIVE_KEY and SALESFORCE_LIVE_SECRET set it then asks Salesforce what only
 * Salesforce can answer (service-checks.ts), once a "yes" was typed: that part reads alone and takes about 50 of the
 * org's API calls. The names are not those of Salesforce's own tools, so a shell set up for them starts nothing. Every
 * line of the checks goes through plain-output.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { readConnectionOptions } from "../../src/connection-options";
import { FIELDS } from "../helpers/credentials";
import { fakeSalesforce } from "../helpers/fake-salesforce";
import { listed, orgOf } from "../helpers/org";
import { records } from "../helpers/run";
import { plainLines } from "./plain-output";

const NEEDED = ["HOST", "KEY", "SECRET"] as const;
const setting = (name: string): string => process.env[`SALESFORCE_LIVE_${name}`] ?? "";
const given = NEEDED.filter((name) => setting(name) !== "");
if (given.length > 0 && given.length < NEEDED.length) {
  throw new Error(
    `The check on Salesforce needs each of ${NEEDED.map((name) => `SALESFORCE_LIVE_${name}`).join(", ")}`,
  );
}
const secrets = NEEDED.map(setting).filter(Boolean);

const scratch = mkdtempSync(join(tmpdir(), "salesforce-live-"));
let failed = false;

/** Runs a file of checks under one runtime and prints what it says without what names an org. */
async function check(runtime: string, file: string, facts: object, timeout: number): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify(facts), { mode: 0o600 });
  const show = async (output: ReadableStream<Uint8Array>): Promise<void> => {
    for await (const line of plainLines(output, secrets)) console.log(line);
  };
  const child = Bun.spawn([runtime, join(import.meta.dir, file), input], { stdout: "pipe", stderr: "pipe", timeout });
  const [exitCode] = await Promise.all([child.exited, show(child.stdout), show(child.stderr)]);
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
  const { objects, describes } = orgOf(["Account", "Contact", "Thing__c"]);
  const wrong = "SELECT Nmae FROM Account WHERE Name = 'Jane Doe'";
  const said = `\n${wrong}\n       ^\nERROR at Row:1:Column:8\nNo such column 'Nmae' on entity 'Account'.`;
  const accounts = `{"totalSize":2,"done":true,"records":[
    {"attributes":{"type":"Account"},"Name":"one","Owner":null,"Big__c":9223372036854775807,"Contacts":null},
    {"attributes":{"type":"Account"},"Name":"two","Owner":{"attributes":{"type":"User"},"Name":"Ann"},"Big__c":5,
     "Contacts":{"totalSize":1,"done":true,"records":[{"attributes":{"type":"Contact"},"LastName":"X"}]}}]}`;
  const server = await fakeSalesforce({
    objects: [...objects, listed("AccountHistory", { associateEntityType: "History" })],
    describes,
    used: 13_000,
    queries: {
      "SELECT Name, Owner.Name, Big__c, (SELECT LastName FROM Contacts) FROM Account": { answer: { body: accounts } },
      "SELECT Id FROM Account": { records: records(250) },
      [wrong]: { answer: { status: 400, body: [{ errorCode: "INVALID_FIELD", message: said }] } },
    },
    interrupt: ({ statement }) => (statement === "SELECT Id FROM Slow__c" ? "silent" : undefined),
  });
  try {
    for (const runtime of [process.execPath, "node"]) {
      // oxlint-disable-next-line no-await-in-loop -- one runtime after the other.
      await check(runtime, "scripted-checks.ts", { provider, port: server.port, connection: FIELDS }, 60_000);
    }
    if (server.unknown.length > 0) failed = true;
    console.log(`${server.unknown.length === 0 ? "ok  " : "FAIL"} queries nobody expected: ${server.unknown.length}`);
  } finally {
    await server.close();
  }
}

async function onSalesforce(): Promise<void> {
  const connection = { host: setting("HOST"), user: setting("KEY"), password: setting("SECRET") };
  // Read as the package reads it, so that no secret goes to a host that is no My Domain.
  const { origin } = readConnectionOptions(connection);
  secrets.push(origin.host);
  console.log(`
On Salesforce: about 50 of the org's API calls, which read alone, and one query that may run for up to two minutes. It
creates and changes nothing. One session stays open until the org's settings end it.`);
  if (prompt('Type "yes" to go on:') !== "yes") return console.log("     not run");
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const bundle = join(scratch, "out", "dist", "index.mjs");
  return check("node", "service-checks.ts", { bundle, address: `https://${origin.host}`, connection }, 600_000);
}

try {
  await onScriptedServer();
  if (given.length > 0) await onSalesforce();
  else console.log("     on Salesforce: not run, SALESFORCE_LIVE_HOST is not set");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
