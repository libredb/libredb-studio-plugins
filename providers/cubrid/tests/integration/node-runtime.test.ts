/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * the child loads the bundle and opens, reads, stops a statement and closes against the test's own broker.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { startBroker } from "../helpers/broker";
import { PASSWORD } from "../helpers/endpoint";
import { runUnderNode } from "../helpers/node-child";
import { long, TYPE } from "../helpers/wire";

const BOUND_MS = 120_000;
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "cubrid-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the built bundle runs a statement under Node.js, and ends one that is cancelled",
  async () => {
    const child = path.join(scratch, "child.mjs");
    const bundle = pathToFileURL(path.join(scratch, "out", "dist", "index.mjs")).href;
    writeFileSync(
      child,
      `import { lookup } from "node:dns";
const { default: record } = await import(process.argv[2]);
const call = () => ({ deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000), socketEgress: { lookup: () => lookup } });
const policy = { readOnly: false, sendsStatements: true, refuseWrites: true };
const connection = { host: "127.0.0.1", port: Number(process.argv[3]), database: "demodb", user: "alice", password: ${JSON.stringify(PASSWORD)}, allowInsecureAuth: true };
const { handle, serverVersion } = await record.impl.open({ ...call(), engine: "cubrid", policy, connection });
const page = { limit: 10, offset: 0 };
const { results: [source] } = await record.impl.console.execute(handle, { statement: "SELECT a FROM t", page }, call());
const { rows } = await source.next({ maxRows: 10, maxBytes: 1048576, measure: () => 1 });
await source.close();
const running = record.impl.console.execute(handle, { statement: "SELECT slow FROM t", page, runId: "r" }, call()).catch((error) => error.message);
await new Promise((resolve) => setTimeout(resolve, 150));
const cancelled = await record.impl.console.cancel(handle, { runId: "r" }, call());
const message = await running;
await record.impl.close(handle, call());
console.log(JSON.stringify({ serverVersion, rows, ...cancelled, message }));
`,
    );
    const broker = await startBroker({
      script: (statement) => ({
        columns: [{ name: "a", type: TYPE.bigint }],
        rows: [[long(BigInt("9223372036854775807"))]],
        runsFor: statement.includes("slow") ? 4_000 : 0,
      }),
    });
    expect(await runUnderNode(child, [bundle, String(broker.port)], { heapMiB: 256, timeoutMs: 30_000 })).toEqual({
      serverVersion: "11.4.7.1995.1a2b3c4",
      rows: [["9223372036854775807"]],
      cancelled: true,
      message: "The statement was cancelled.",
    });
    expect(broker.signals).toHaveLength(1);
    await broker.idle();
    await broker.stop();
  },
  BOUND_MS,
);
