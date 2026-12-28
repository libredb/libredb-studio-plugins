/**
 * The package against real servers: starts Apache Hive, Apache Impala or Apache Kyuubi in containers of its own
 * (servers.ts), fills it (seed.ts), builds the package, and runs the checks of live-checks.ts on the built bundle under
 * Bun and under Node.js, once for each kind of login the product has. It removes its containers at the end, also after
 * a failure, and exits with 1 when a check failed.
 *
 * It needs Docker, openssl and `node` on the path. Run it from the package, for one product or for each in turn:
 *   bun run live:hive -- --product hive
 * With `--capture` it also writes the replies the tests replay (captures.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { engineOf, seed, seedGuarded, SLOW } from "./seed";
import {
  LDAP_PASSWORD,
  LDAP_USER,
  type Login,
  makeCertificates,
  type ProductName,
  removeFiles,
  startServer,
  stopServers,
} from "./servers";

const LOGINS: Readonly<Record<ProductName, readonly Login[]>> = {
  hive: ["open", "nosasl", "ldap", "guarded"],
  impala: ["open", "ldap"],
  kyuubi: ["open", "ldap"],
};

const { values } = parseArgs({ options: { product: { type: "string" }, capture: { type: "boolean" } } });
const products = Object.keys(LOGINS).filter(
  (name) => values.product === undefined || name === values.product,
) as ProductName[];
if (products.length === 0) throw new Error("--product is hive, impala or kyuubi");

const scratch = mkdtempSync(join(tmpdir(), "hive-live-"));
let failed = false;

function clean(): void {
  stopServers();
  removeFiles();
  rmSync(scratch, { recursive: true, force: true });
}
// An interrupted run leaves no server behind.
process.once("SIGINT", () => {
  clean();
  process.exit(130);
});

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const certificates = makeCertificates();
  for (const product of products) {
    for (const login of LOGINS[product]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time.
      const server = await startServer(product, login);
      if (login === "open") {
        // oxlint-disable-next-line no-await-in-loop -- one server at a time.
        await seed(server);
        // oxlint-disable-next-line no-await-in-loop -- one server at a time.
        if (values.capture === true) await capture(server);
      }
      // oxlint-disable-next-line no-await-in-loop -- one server at a time.
      if (login === "guarded") await seedGuarded(server);
      const input = join(scratch, "input.json");
      const facts = {
        ...{ ...server, ...certificates, engine: engineOf(product), slow: SLOW[product] },
        bundle: join(scratch, "out", "dist", "index.mjs"),
        ldap: { user: LDAP_USER, password: LDAP_PASSWORD },
      };
      writeFileSync(input, JSON.stringify(facts), { mode: 0o600 });
      for (const runtime of [process.execPath, "node"]) {
        const child = Bun.spawn([runtime, join(import.meta.dir, "live-checks.ts"), input], {
          stdout: "inherit",
          stderr: "inherit",
          timeout: 400_000,
        });
        // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
        if ((await child.exited) !== 0) failed = true;
      }
    }
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
