/**
 * The package against real catalogs: for each product it starts the servers of stack.ts, writes the data of seed.ts,
 * builds the package, and runs live-checks.ts on the built bundle under Bun and under Node.js. It removes its
 * containers at the end, also after a failure, and exits with 1 when a check failed.
 *
 * It needs Docker and `node` on the path, 2 CPUs and 3 GB, and takes about a minute for each product. Lakekeeper asks
 * for the acceptance of its terms, which this program sends: whoever runs it for Lakekeeper accepts them.
 * Run it from the package:
 *   bun run live:iceberg                                    every product
 *   bun run live:iceberg -- polaris-1.10.0 nessie-0.110.2   some of them
 *   bun run live:iceberg -- --large=10000 --many=450        with a larger table and more namespaces
 * With `--capture` it also writes the fixtures the tests replay (captures.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { adminOf } from "./admin";
import { capture } from "./captures";
import { seed } from "./seed";
import { type Product, PRODUCTS, startStack, stopStack } from "./stack";

const given = process.argv.slice(2);
const asked = given.filter((argument) => !argument.startsWith("--"));
const unknown = asked.filter((name) => !(PRODUCTS as readonly string[]).includes(name));
if (unknown.length > 0) throw new Error(`no product ${unknown.join(", ")}: take one of ${PRODUCTS.join(", ")}`);
const numberOf = (name: string, otherwise: number): number =>
  Number(given.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise);
const [large, many] = [numberOf("large", 1_200), numberOf("many", 120)];
const scratch = mkdtempSync(join(tmpdir(), "iceberg-live-"));
let failed = false;

function clean(): void {
  stopStack();
  rmSync(scratch, { recursive: true, force: true });
}
// A run that is stopped leaves no server and no key behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    clean();
    process.exit(130);
  });
}

async function runProduct(product: Product, checks: string): Promise<void> {
  const dir = join(scratch, product);
  mkdirSync(dir);
  const stack = startStack(product, dir);
  const admin = await adminOf(stack);
  const seeded = await seed(stack, admin, many, large);
  if (given.includes("--capture")) await capture(stack, admin);
  const input = join(scratch, "input.json");
  const bundle = join(scratch, "out", "dist", "index.mjs");
  writeFileSync(input, JSON.stringify({ bundle, ...stack, admin, seeded }), { mode: 0o600 });
  for (const runtime of [process.execPath, "node"]) {
    const child = Bun.spawn([runtime, checks, input], { stdout: "inherit", stderr: "inherit", timeout: 300_000 });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on one server.
    if ((await child.exited) !== 0) failed = true;
  }
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  // Node.js resolves no import of TypeScript without its extension, so the checks are one module for both runtimes.
  const checks = join(scratch, "live-checks.mjs");
  const entry = join(import.meta.dir, "live-checks.ts");
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: checks });
  for (const product of asked.length === 0 ? PRODUCTS : (asked as Product[])) {
    // oxlint-disable-next-line no-await-in-loop -- one product at a time.
    await runProduct(product, checks);
    stopStack();
  }
} finally {
  clean();
}
process.exitCode = failed ? 1 : 0;
