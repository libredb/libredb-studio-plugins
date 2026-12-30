/**
 * The package's live check, by hand:
 *   bun run live:googlesheets
 *
 * It first runs scripted-checks.ts under Bun and under Node.js against this package's own scripted server, which needs
 * nothing and says nothing about Google Sheets.
 *
 * With GOOGLESHEETS_LIVE_SPREADSHEET (an address or an id) and GOOGLESHEETS_LIVE_KEY_FILE (a path) set it then asks
 * Google what only Google can answer (service-checks.ts), once a "yes" was typed. docs/googlesheets.md says how the
 * spreadsheet is prepared. GOOGLESHEETS_LIVE_UNSHARED names a second one that is not shared, `--chart-query` asks the
 * chart query address once, and `--quota` uses up the account's reads of one minute. Every line of the checks goes
 * through plain-output.ts.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { readConnectionOptions } from "../../src/connection-options";
import { fault, gridRange, number, sheet, text } from "../helpers/cells";
import { fields } from "../helpers/credentials";
import { fakeGoogle, quotaError, spreadsheetOf } from "../helpers/fake-google-sheets";
import { plainLines } from "./plain-output";

const setting = (name: string): string => process.env[`GOOGLESHEETS_LIVE_${name}`] ?? "";
const [spreadsheet, keyFile, unshared] = ["SPREADSHEET", "KEY_FILE", "UNSHARED"].map(setting) as [
  string,
  string,
  string,
];
if ((spreadsheet === "") !== (keyFile === "")) {
  throw new Error("The check on Google Sheets needs both GOOGLESHEETS_LIVE_SPREADSHEET and GOOGLESHEETS_LIVE_KEY_FILE");
}

const scratch = mkdtempSync(join(tmpdir(), "googlesheets-live-"));
let failed = false;

/** Runs a file of checks under one runtime and prints what it says without what names a spreadsheet or an account. */
async function check(runtime: string, file: string, facts: object, secrets: readonly string[], timeout: number) {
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
  const orders = [
    ["Date", "Customer", "Total"],
    [number(46_386, "DATE"), "Ada", number(19.9, "CURRENCY")],
    [number(46_387, "DATE"), "Bo", fault("DIVIDE_BY_ZERO")],
  ];
  const server = await fakeGoogle({
    ...spreadsheetOf(
      sheet(0, "Orders", orders, { tables: [{ name: "Invoices", range: gridRange(0, 0, 0, 3, 3) }] }),
      {
        id: 1,
        title: "Large",
        rows: 90_000,
        columns: 25,
        make: (row, column) => (row === 0 ? text(`c${column + 1}`) : number(row)),
      },
      sheet(2, "Archive", [["Year"], [2_025]], { hidden: true }),
    ),
    namedRanges: [{ name: "Rates", range: gridRange(0, 1, 2, 3, 3) }],
  });
  server.instead = ({ ranges }) => {
    if (ranges.some((range) => range.includes("!Y9:"))) return "hang";
    return ranges.some((range) => range.includes("!X9:")) ? quotaError() : undefined;
  };
  try {
    for (const runtime of [process.execPath, "node"]) {
      // oxlint-disable-next-line no-await-in-loop -- one runtime after the other.
      await check(runtime, "scripted-checks.ts", { provider, port: server.port, connection: fields() }, [], 120_000);
    }
  } finally {
    await server.close();
  }
}

async function onGoogle(): Promise<void> {
  const connection = { database: spreadsheet, password: readFileSync(keyFile, "utf8") };
  // Read as the package reads it, so that a wrong address or key ends here and nothing is sent.
  const { spreadsheetId } = readConnectionOptions(connection);
  const unsharedId =
    unshared === "" ? undefined : readConnectionOptions({ ...connection, database: unshared }).spreadsheetId;
  const [chartQuery, quota] = ["--chart-query", "--quota"].map((flag) => process.argv.includes(flag));
  console.log(`
On Google Sheets: about 30 of the 60 reads a minute of this service account, at no price. Nothing is changed.${quota ? "\n--quota uses up the rest of them: whoever shares the key waits for a minute." : ""}${chartQuery ? "\n--chart-query sends the token once to docs.google.com, which the package never does." : ""}`);
  if (prompt('Type "yes" to go on:') !== "yes") return console.log("     not run");
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const key = JSON.parse(connection.password) as Record<string, unknown>;
  const secrets = [spreadsheetId, unsharedId, key.client_email, key.project_id, key.private_key_id, key.client_id];
  const facts = {
    bundle: join(scratch, "out", "dist", "index.mjs"),
    connection,
    spreadsheetId,
    unsharedId,
    chartQuery,
    quota,
  };
  return check(
    "node",
    "service-checks.ts",
    facts,
    secrets.filter((each): each is string => typeof each === "string" && each !== ""),
    600_000,
  );
}

try {
  await onScriptedServer();
  if (spreadsheet === "") console.log("     on Google Sheets: not run, GOOGLESHEETS_LIVE_SPREADSHEET is not set");
  else await onGoogle();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
