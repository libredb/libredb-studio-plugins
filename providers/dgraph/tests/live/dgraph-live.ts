/**
 * The package against real servers: builds it, then starts Dgraph in each of the modes of stack.ts, one after the
 * other, fills each (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js.
 * What a server holds has to be equal before and after them, by witnesses that one more name changes. It removes its
 * container at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 3 GB for the container, and `node` and `openssl` on the path. Run it from the
 * package:
 *   bun run live:dgraph
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --mode=<mode>` it runs a
 * part of it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { NUMBERS, seed, USERS, witnessesOf, writeOneMore } from "./seed";
import { MODES, type Server, startServer, stopServer, TOKEN_SECONDS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "dgraph-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const wanted = process.argv.find((each) => each.startsWith("--mode="))?.slice("--mode=".length);
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: Server): Promise<void> {
  const input = join(scratch, "input.json");
  const facts = { ...server, bundle, numbers: NUMBERS, users: USERS, tokenSeconds: TOKEN_SECONDS };
  writeFileSync(input, JSON.stringify(facts), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 200_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

/** The names of the witnesses that differ. */
const changed = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] =>
  Object.keys(before).filter((name) => before[name] !== after[name]);

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const mode of MODES.filter((each) => wanted === undefined || each === wanted)) {
    /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
    const server = await startServer(mode);
    await seed(server);
    if (process.argv.includes("--capture") && mode === server.version) await capture(server);
    const before = await witnessesOf(server);
    await check(server);
    const after = await witnessesOf(server);
    const wrote = changed(before, after);
    await writeOneMore(server);
    const control = changed(after, await witnessesOf(server));
    const isSound = wrote.length === 0 && control.length > 0;
    if (!isSound) failed = true;
    console.log(
      `${isSound ? "ok   " : "FAIL "} ${Object.keys(before).length} witnesses of what ${mode} holds: ${wrote.length} changed by the checks (${wrote.join(", ")}), ${control.length} by one more name`,
    );
    stopServer();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
