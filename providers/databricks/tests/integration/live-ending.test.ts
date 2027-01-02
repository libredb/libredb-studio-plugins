/**
 * The live check's part on Databricks, ended while its long statement runs. Nobody watches that statement any more, and
 * it is billed until its limit, so a signal stops it first. The service is this package's own scripted server.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { TOKEN_FIELDS, WAREHOUSE_ID } from "../helpers/credentials";
import { fakeDatabricks } from "../helpers/fake-databricks";
import { NUMBERS } from "../helpers/statements";
import { makeTlsMaterial } from "../helpers/tls-material";

const PACKAGE = resolve(import.meta.dir, "../..");
const LONG = "range(1000000000000)";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The checks while their long statement runs, which the service goes on with until somebody stops it. */
async function atLongStatement() {
  const node = Bun.which("node");
  if (node === null) throw new Error("The test needs Node.js.");
  const scratch = mkdtempSync(join(tmpdir(), "databricks-live-ending-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const server = await fakeDatabricks({
    script: (sql) => (sql.includes(LONG) ? { ms: 600_000 } : { columns: NUMBERS, chunks: [[["1"]]] }),
  });
  // What the checks ask past the package goes over HTTPS alone.
  const material = makeTlsMaterial("localhost");
  const direct = await fakeDatabricks({ tls: material.server });
  cleanups.push(server.close, direct.close);
  const [bundle, ca, input] = ["provider.mjs", "ca.crt", "input.json"].map((name) => join(scratch, name)) as [
    string,
    string,
    string,
  ];
  const origin = JSON.stringify({ scheme: "http", host: "127.0.0.1", port: server.port });
  await build({
    stdin: {
      contents: `import { databricksProviderImpl } from "./src/provider";
        export default { impl: databricksProviderImpl({ origin: ${origin} }) };`,
      resolveDir: PACKAGE,
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: bundle,
  });
  writeFileSync(ca, material.ca);
  const host = `localhost:${direct.port}`;
  writeFileSync(
    input,
    JSON.stringify({ bundle, host, warehouseId: WAREHOUSE_ID, connection: TOKEN_FIELDS, functions: [] }),
  );
  const child = Bun.spawn([node, join(PACKAGE, "tests/live/service-checks.ts"), input], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: ca },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const said = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // The sixth of its stops waits half a second, so the signal finds a statement that nobody has stopped.
  const long = () => [...server.statements.values()].filter(({ sql }) => sql.includes(LONG)).length;
  // oxlint-disable-next-line no-await-in-loop -- one look after the other.
  while (long() < 6 && child.exitCode === null) await Bun.sleep(2);
  return { child, said, server, long, input };
}

test("the file with the token is gone before the long statement runs", async () => {
  const { child, long, input } = await atLongStatement();
  const held = existsSync(input);
  child.kill("SIGKILL");
  await child.exited;
  expect({ held, long: long() }).toEqual({ held: false, long: 6 });
}, 40_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test.skipIf(process.platform === "win32")(
    `${signal} stops the statement that runs (not on Windows, which ends the process at once and delivers no signal)`,
    async () => {
      const { child, said, server, long, input } = await atLongStatement();
      const held = existsSync(input);
      child.kill(signal);
      const exitCode = await child.exited;
      const [out, err] = await said;
      const running = server.states().filter((state) => state === "RUNNING").length;
      expect({ exitCode, running, long: long(), held, err }).toEqual({
        exitCode: 1,
        running: 0,
        long: 6,
        held: false,
        err: "",
      });
      expect(out).toEndWith(`ended by ${signal}: what ran was told to stop\n`);
    },
    40_000,
  );
}
