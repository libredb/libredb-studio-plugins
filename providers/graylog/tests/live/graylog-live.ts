/**
 * The package against real servers: builds the package, then starts both tested versions of Graylog, one after the
 * other, each with its storage, its database and a gateway (stack.ts), fills them (seed.ts) and runs the checks of
 * live-checks.ts on the built bundle under Bun and under Node.js: with everything there, with a limit on the range of a
 * search, and with a part of the storage gone. It compares what is stored before and after, removes its containers at
 * the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 4 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:graylog
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- 7.2.3` it runs that
 * version alone.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed } from "./seed";
import { lastWritten, limitRange, loseShard, type Servers, startServers, stopServers, stored, VERSIONS } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "graylog-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** What is stored once the server's own work on the new indices is over, which writes some documents of its own. */
async function settledStore(servers: Servers): Promise<Readonly<Record<string, number>>> {
  let before = await stored(servers);
  for (let tries = 0; tries < 20; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again until two in a row are the same.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const now = await stored(servers);
    if (changedOf(before, now).length === 0) return now;
    before = now;
  }
  throw new Error("the server goes on writing while nobody asks it for anything");
}

/** What the server writes of itself whenever it has something to say: its log, and an event for each notification. */
const OF_ITSELF: readonly string[] = ["system_messages", "notifications", "index gl-system-events_0"];

const changedOf = (before: Readonly<Record<string, number>>, after: Readonly<Record<string, number>>): string[] =>
  Object.keys({ ...before, ...after })
    .filter((name) => before[name] !== after[name] && !OF_ITSELF.includes(name))
    .map((name) => `${name} ${before[name] ?? 0} then ${after[name] ?? 0}`);

/** Runs the checks of one phase on the servers under both runtimes. */
async function check(phase: "whole" | "short" | "red", servers: Servers, seeded: object): Promise<void> {
  const file = join(scratch, "input.json");
  writeFileSync(file, JSON.stringify({ bundle, phase, ...servers, ...seeded }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), file], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 400_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on the same servers.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const chosen = VERSIONS.filter((version) => process.argv.includes(version));
  for (const version of chosen.length === 0 ? VERSIONS : chosen) {
    /* oxlint-disable no-await-in-loop -- one version at a time, so their memory is never held together. */
    const servers = await startServers(version, join(scratch, version));
    const seeded = await seed(servers);
    if (process.argv.includes("--capture")) await capture(servers, seeded);
    const before = await settledStore(servers);
    await check("whole", servers, seeded);
    const changed = changedOf(before, await stored(servers));
    if (changed.length > 0) failed = true;
    console.log(
      `${changed.length === 0 ? "ok   " : "FAIL "} ${Object.keys(before).length} indices and collections hold as many documents as before${changed.map((each) => `, ${each}`).join("")}`,
    );
    if (changed.length > 0) console.log(await lastWritten(servers));
    await limitRange(servers, "PT1H");
    await check("short", servers, seeded);
    await limitRange(servers, "PT0S");
    await loseShard(servers);
    await check("red", servers, seeded);
    stopServers();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopServers();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
