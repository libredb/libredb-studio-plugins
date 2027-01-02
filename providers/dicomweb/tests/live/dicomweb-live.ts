/**
 * The package against real archives: builds the package, then starts Orthanc and dcm4chee-arc in each of the ways of
 * stack.ts, one after the other, fills each (seed.ts) and runs the checks of live-checks.ts on the built bundle under
 * Bun and under Node.js. What an archive holds has to be equal before and after them, by witnesses that one more stored
 * study changes. It removes its containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 4 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:dicomweb
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --mode=<mode>` it runs a
 * part of it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { seed, storeOneMore, storeTwoNumbers, STUDIES } from "./seed";
import { type Archive, type Mode, MODES, settledWitnesses, startArchive, stopArchive, witnessesOf } from "./stack";

/** How many instances the long series has, where its length is what is looked at. */
const INSTANCES: Readonly<Partial<Record<Mode, number>>> = { orthanc: 5_000, dcm4chee: 5_000 };
const FEWER = 300;

const scratch = mkdtempSync(join(tmpdir(), "dicomweb-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const wanted = process.argv.find((each) => each.startsWith("--mode="))?.slice("--mode=".length);
let failed = false;
// An interrupted run leaves no archive behind.
process.once("SIGINT", () => {
  stopArchive();
  process.exit(130);
});

/** Runs the checks on one archive under both runtimes. */
async function check(archive: Archive, instances: number): Promise<void> {
  const input = join(scratch, "input.json");
  writeFileSync(input, JSON.stringify({ ...archive, bundle, studies: STUDIES + 1, instances }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 400_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one archive.
    if ((await child.exited) !== 0) failed = true;
  }
}

/** The names of the witnesses that differ. */
const changed = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] =>
  Object.keys(before).filter((name) => before[name] !== after[name]);

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const mode of MODES.filter((each) => wanted === undefined || each === wanted)) {
    const instances = INSTANCES[mode] ?? FEWER;
    /* oxlint-disable no-await-in-loop -- one archive at a time, so their memory is never held together. */
    const archive = await startArchive(mode);
    await seed(archive, instances);
    if (process.argv.includes("--capture") && archive.cap === undefined && archive.client === undefined) {
      await capture(archive);
    }
    await storeTwoNumbers(archive);
    const before = await settledWitnesses(archive);
    await check(archive, instances);
    const after = await witnessesOf(archive);
    const wrote = changed(before, after);
    await storeOneMore(archive);
    const control = changed(after, await witnessesOf(archive));
    const isSound = wrote.length === 0 && control.length > 0;
    if (!isSound) failed = true;
    console.log(
      `${isSound ? "ok   " : "FAIL "} ${Object.keys(before).length} witnesses of what ${mode} holds: ${wrote.length} changed by the checks (${wrote.join(", ")}), ${control.length} by one more study`,
    );
    stopArchive();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopArchive();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
