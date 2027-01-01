/**
 * The package against real servers: builds the package, then starts each tested version of Typesense as one node, with
 * TLS, with a smaller page of hits and as a cluster, one after the other (stack.ts), fills it (seed.ts) and runs the
 * checks of live-checks.ts on the built bundle under Bun and under Node.js. It removes its containers at the end, also
 * after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker with 2 CPUs and 5 GB for the containers, `openssl`, and `node` on the path. Run it from the package:
 *   bun run live:typesense
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- --version=<version>` or
 * `-- --mode=<mode>` it runs a part of it. What no text of a search may reach is listened for by a service of the
 * check's own, which needs the image of Node.js named in stack.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { makeKeys, ORDERS, seed, VECTORS } from "./seed";
import {
  hasDocuments,
  LISTENER,
  type Mode,
  NODES,
  type Server,
  startListener,
  startServer,
  stopServer,
  VERSIONS,
} from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "typesense-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
const given = (name: string) => process.argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);
const [wantedVersion, wantedMode] = [given("version"), given("mode")];
const MODES: readonly Mode[] = ["keyed", "tls", "small", "cluster"];
let failed = false;
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  stopServer();
  process.exit(130);
});

/** Runs the checks on one server under both runtimes. */
async function check(server: Server, keys: Readonly<Record<string, string>>, listener: object): Promise<void> {
  const input = join(scratch, "input.json");
  const others = server.mode === "cluster" ? NODES.slice(1) : [];
  const more = { bundle, keys, orders: ORDERS, vectors: VECTORS, others, ...listener };
  writeFileSync(input, JSON.stringify({ ...server, ...more }), { mode: 0o600 });
  // A cluster is broken by its check, so each run of it has one of its own.
  const runtimes = server.mode === "cluster" ? [process.execPath] : [process.execPath, "node"];
  for (const runtime of runtimes) {
    const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 400_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  for (const version of VERSIONS.filter((each) => wantedVersion === undefined || each === wantedVersion)) {
    for (const mode of MODES.filter((each) => wantedMode === undefined || each === wantedMode)) {
      /* oxlint-disable no-await-in-loop -- one server at a time, so their memory is never held together. */
      const server = await startServer(version, mode);
      await seed(server);
      await hasDocuments(server, "orders", ORDERS);
      const keys = mode === "keyed" ? await makeKeys(server) : {};
      if (mode === "keyed" && process.argv.includes("--capture")) await capture(server, keys);
      await check(server, keys, mode === "keyed" && startListener() ? { listener: LISTENER } : {});
      stopServer();
      /* oxlint-enable no-await-in-loop */
    }
  }
} finally {
  stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
