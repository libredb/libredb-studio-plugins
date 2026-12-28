/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * the child loads the bundle and opens, reads and closes against the test's own server.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { startFakeHive } from "../helpers/fake-hive";
import { runUnderNode } from "../helpers/node-child";
import { PASSWORD } from "../helpers/served";

const BOUND_MS = 120_000;

let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "hive-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the built bundle runs a statement under Node.js over TCP and HTTP",
  async () => {
    const child = path.join(scratch, "child.mjs");
    const bundle = pathToFileURL(path.join(scratch, "out", "dist", "index.mjs")).href;
    writeFileSync(
      child,
      `import { lookup } from "node:dns";
const { default: record } = await import(process.argv[2]);
const [port, transport] = process.argv.slice(3);
const call = () => ({ deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000), socketEgress: { lookup: () => lookup } });
const policy = { readOnly: false, sendsStatements: true, refuseWrites: true };
const connection = { host: "127.0.0.1", port: Number(port), thriftTransport: transport, user: "alice", password: ${JSON.stringify(PASSWORD)} };
const { handle, serverVersion } = await record.impl.open({ ...call(), engine: "hive", policy, connection });
const { results: [source] } = await record.impl.console.execute(handle, { statement: "SELECT 1", page: { limit: 10, offset: 0 } }, call());
const { rows } = await source.next({ maxRows: 10, maxBytes: 1048576, measure: () => 1 });
await source.close();
await record.impl.close(handle, call());
console.log(JSON.stringify({ serverVersion, rows }));
`,
    );
    for (const mode of ["sasl", "http"] as const) {
      const server = await startFakeHive({
        mode,
        statement: () => ({ columns: [{ name: "a", type: 4 }], rows: [[BigInt("9223372036854775807")]] }),
      });
      const args = [bundle, String(server.port), mode === "http" ? "http" : "binary"];
      expect(await runUnderNode(child, args, { heapMiB: 256, timeoutMs: 30_000 })).toEqual({
        serverVersion: "4.2.1",
        rows: [["9223372036854775807"]],
      });
      expect(server.names().filter((name) => name === "CloseSession")).toHaveLength(2);
      await server.stop();
    }
  },
  BOUND_MS,
);
