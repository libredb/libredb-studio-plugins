/**
 * The package against Azurite: builds the package, starts the emulator twice, over HTTP and over HTTPS (stack.ts), fills
 * both (seed.ts) and runs the checks of live-checks.ts on the built bundle under Bun and under Node.js. It compares
 * what is stored before and after, the times each message was taken among it, removes its containers at the end, also
 * after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 2 GB for the containers, and `node` on the path. Run it from the package:
 *   bun run live:azurestorage
 * With `-- --capture` it also writes the fixture the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { KEY } from "../helpers/credentials";
import { capture } from "./captures";
import { MANY, MESSAGES, ODD_NAMES, PEEKED, seed, stored } from "./seed";
import { startServers, stopServers } from "./stack";
import { accessToken, accountSas, inHours, resourceSas } from "./writer";

const scratch = mkdtempSync(join(tmpdir(), "azurestorage-live-"));
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** Every sign-in the checks use, made here, where the signing of a SAS is. */
const signIns = () => ({
  key: KEY,
  wrongKey: Buffer.alloc(64, 1).toString("base64"),
  token: accessToken(),
  oldToken: accessToken(-60),
  sas: {
    whole: accountSas(),
    writing: accountSas({ sp: "rwdl", se: inHours(5) }),
    blobsAlone: accountSas({ ss: "b" }),
    readAlone: accountSas({ sp: "r" }),
    container: resourceSas("container", "trial", "rl"),
    table: resourceSas("table", "orders", "r"),
    range: resourceSas("table", "orders", "r", { spk: "eu", epk: "eu" }),
    queue: resourceSas("queue", "jobs", "r"),
  },
});

try {
  const bundle = join(scratch, "out", "dist", "index.mjs");
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const servers = await startServers(join(scratch, "cert"));
  await Promise.all(servers.map(seed));
  if (process.argv.includes("--capture")) await capture(servers[0]);
  const before = await Promise.all(servers.map(stored));
  const file = join(scratch, "input.json");
  const [plain, secure] = servers;
  const seeded = { many: MANY, peeked: PEEKED, messages: MESSAGES, oddNames: ODD_NAMES };
  writeFileSync(file, JSON.stringify({ bundle, plain, secure, seeded, ...signIns() }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), file], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 300_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on the same servers.
    if ((await child.exited) !== 0) failed = true;
  }
  const after = await Promise.all(servers.map(stored));
  const same = Bun.deepEquals(before, after);
  if (!same) failed = true;
  console.log(
    `${same ? "ok   " : "FAIL "} each container, table and queue holds what it held, and no message was taken once more`,
  );
} finally {
  console.log(`removed ${stopServers()} containers`);
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
