/**
 * The package's live check, by hand and in no workflow. It starts no server:
 *   bun providers/dremio/tests/live/dremio-live.ts
 *
 * It first runs checks.ts under Bun and under Node.js against this package's own scripted server, which needs nothing
 * and says nothing about Dremio.
 *
 * With DREMIO_LIVE_URL set, such as https://dremio.example.org:9047, and either DREMIO_LIVE_USER and
 * DREMIO_LIVE_PASSWORD or DREMIO_LIVE_TOKEN, it then asks that server. DREMIO_LIVE_CA names a file with the authority
 * of its certificate, where the machine does not know it. It writes nothing there, unless DREMIO_LIVE_WRITE_IN names a
 * folder as a statement does, such as lake."a folder": then it makes, fills and drops one table of a random name in it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD_FIELDS } from "../helpers/credentials";
import { fakeDremio } from "../helpers/fake-dremio";
import { NUMBERS } from "../helpers/statements";

const setting = (name: string): string | undefined => process.env[`DREMIO_LIVE_${name}`] || undefined;

/** The connection the settings name, or undefined where they name none. */
function given(): object | undefined {
  const url = setting("URL");
  if (url === undefined) return undefined;
  const { protocol, hostname, port, pathname } = new URL(url);
  if (!["http:", "https:"].includes(protocol) || pathname !== "/") {
    throw new Error("DREMIO_LIVE_URL is an http:// or https:// address without a path");
  }
  const [user, password, token] = [setting("USER"), setting("PASSWORD"), setting("TOKEN")];
  if (token === undefined && (user === undefined || password === undefined)) {
    throw new Error("Set DREMIO_LIVE_USER and DREMIO_LIVE_PASSWORD, or DREMIO_LIVE_TOKEN");
  }
  const isTls = protocol === "https:";
  const ca = setting("CA");
  const verified =
    ca === undefined ? { mode: "verify-system" } : { mode: "verify-full", caCert: readFileSync(ca, "utf8") };
  return {
    connection: {
      host: hostname,
      port: port === "" ? (isTls ? 443 : 80) : Number(port),
      ...(token === undefined ? { authMethod: "password", user, password } : { authMethod: "token", password: token }),
    },
    tls: isTls ? verified : { mode: "disable" },
    writeIn: setting("WRITE_IN"),
  };
}

const scratch = mkdtempSync(join(tmpdir(), "dremio-live-"));
let failed = false;

/** Runs the checks under one runtime; a signal is passed on to them, and waited for while they clean up. */
async function check(runtime: string, facts: object): Promise<void> {
  const child = Bun.spawn([runtime, join(import.meta.dir, "checks.ts")], {
    stdin: new Blob([JSON.stringify({ bundle, ...facts })]),
    stdout: "inherit",
    stderr: "inherit",
    timeout: 600_000,
  });
  const pass = (signal: NodeJS.Signals): void => child.kill(signal);
  process.on("SIGINT", pass).on("SIGTERM", pass).on("SIGHUP", pass);
  if ((await child.exited) !== 0) failed = true;
  process.off("SIGINT", pass).off("SIGTERM", pass).off("SIGHUP", pass);
}

const RUNTIMES = [process.execPath, "node"];
let bundle = "";
try {
  const server = given();
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  bundle = pathToFileURL(join(scratch, "out", "dist", "index.mjs")).href;
  const scripted = await fakeDremio({
    catalog: [
      { path: ["lake"], type: "CONTAINER", containerType: "SOURCE" },
      { path: ["lake", "orders"], type: "DATASET", datasetType: "PROMOTED", fields: [] },
    ],
    script: () => ({ columns: NUMBERS.map((column) => ({ ...column, name: "a" })), rows: ['{"a":"A"}'] }),
  });
  const connection = { ...PASSWORD_FIELDS, host: "127.0.0.1", port: scripted.port };
  try {
    for (const runtime of RUNTIMES) {
      // oxlint-disable-next-line no-await-in-loop -- one runtime after the other.
      await check(runtime, {
        what: "on the scripted server, which says nothing about Dremio",
        isScripted: true,
        connection,
      });
    }
  } finally {
    await scripted.close();
  }
  if (server === undefined) console.log("\nOn a server of Dremio: not run, DREMIO_LIVE_URL is not set");
  else {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    for (const runtime of RUNTIMES) await check(runtime, { what: "on the server of DREMIO_LIVE_URL", ...server });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
