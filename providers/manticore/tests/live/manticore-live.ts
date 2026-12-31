/**
 * The package against real servers: builds the package, then starts Manticore in each version the manifest names
 * (stack.ts), fills it (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js:
 * on a server that asks nobody, on one with users, and on one whose port takes TLS alone. It removes its container at
 * the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path, and takes about ten minutes. Run it from the package:
 *   bun run live:manticore
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --capture-only` it does
 * nothing else. A version behind it, as in `-- 32.1.3`, is the only one that is run. MANTICORE_LIVE_STOPS is how often
 * each kind of statement is stopped in each order, 3 unless given and 4 at most for 27.1.5, whose one server has to serve
 * the copies of both runtimes, and MANTICORE_LIVE_TEXTS how many random searches are compared, 400 unless given.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { random, search, tight } from "../helpers/texts";
import { makeTlsMaterial } from "../helpers/tls-material";
import { capture } from "./captures";
import { READS, WRITES } from "./kinds";
import { seed } from "./seed";
import { must, type Server, type Setup, startServer, stopServer, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "manticore-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const captureOnly = process.argv.includes("--capture-only");
const numberOf = (name: string, otherwise: number): number => Number(process.env[name] ?? otherwise);
const named = VERSIONS.filter((version) => process.argv.includes(version));
const stops = numberOf("MANTICORE_LIVE_STOPS", 3);
const next = random(Date.now() % 1_000_000);
const searches = Array.from({ length: numberOf("MANTICORE_LIVE_TEXTS", 400) }, () => {
  const made = search(next);
  return { ...made, tight: tight(made.text) };
});
let failed = false;
let running: Bun.Subprocess | undefined;
// An interrupted run leaves no server, no check and no folder behind.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => {
    running?.kill();
    stopServer();
    rmSync(scratch, { recursive: true, force: true });
    process.exit(code);
  });
}

/** The rights of each user of the server that has them. */
const RIGHTS: Readonly<Record<string, readonly string[]>> = {
  reader: ["read ON *"],
  one: ["read ON 'types'"],
  writer: ["read ON *", "write ON *"],
  nobody: [],
};

async function addUsers(server: Server): Promise<Record<string, string>> {
  const passwords: Record<string, string> = {};
  /* oxlint-disable no-await-in-loop -- a right is given to a user who is there. */
  for (const [user, rights] of Object.entries(RIGHTS)) {
    passwords[user] = `Live-${randomBytes(18).toString("base64url")}-7a`;
    await must(server, `CREATE USER '${user}' IDENTIFIED BY '${passwords[user]}'`);
    for (const right of rights) await must(server, `GRANT ${right} TO '${user}'`);
  }
  /* oxlint-enable no-await-in-loop */
  return passwords;
}

async function check(server: Server, input: object): Promise<void> {
  const path = join(scratch, "input.json");
  const all = { bundle, ...server, stops, reads: READS, writes: WRITES, searches, ...input };
  writeFileSync(path, JSON.stringify(all), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), path], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 1_800_000,
    });
    running = child;
    // oxlint-disable-next-line no-await-in-loop -- one runtime after the other, so their memory is never held together.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  if (!captureOnly) await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const material = makeTlsMaterial();
  const folder = join(scratch, "tls");
  mkdirSync(folder);
  writeFileSync(join(folder, "server.pem"), material.server.cert);
  writeFileSync(join(folder, "server.key"), material.server.key);
  // The server reads them as a user of its own.
  for (const path of [scratch, folder]) chmodSync(path, 0o755);
  for (const name of ["server.pem", "server.key"]) chmodSync(join(folder, name), 0o644);
  const setups: readonly (readonly [mode: string, setup: Setup])[] = [
    ["open", {}],
    ["users", { auth: true }],
    ["tls", { tls: folder }],
  ];
  /* oxlint-disable no-await-in-loop -- one server at a time. */
  for (const version of named.length > 0 ? named : VERSIONS) {
    for (const [mode, setup] of captureOnly ? setups.slice(0, 1) : setups) {
      const server = await startServer(version, setup);
      if (mode !== "tls") await seed(server);
      if (mode === "open" && (captureOnly || process.argv.includes("--capture"))) await capture(server);
      if (captureOnly) continue;
      const users = mode === "users" ? await addUsers(server) : {};
      await check(server, { mode, users, ca: material.ca, otherCa: material.otherCa });
    }
  }
  /* oxlint-enable no-await-in-loop */
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
