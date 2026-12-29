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
import { PASSWORD, USER } from "../helpers/endpoint";
import { fakeRedshift } from "../helpers/fake-redshift";
import { runUnderNode } from "../helpers/node-child";

const BOUND_MS = 120_000;

let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "redshift-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the built bundle runs a statement under Node.js",
  async () => {
    const child = path.join(scratch, "child.mjs");
    const bundle = pathToFileURL(path.join(scratch, "out", "dist", "index.mjs")).href;
    writeFileSync(
      child,
      `import { lookup } from "node:dns";
const { default: record } = await import(process.argv[2]);
const call = () => ({ deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000), socketEgress: { lookup: () => lookup } });
const policy = { readOnly: false, sendsStatements: true, refuseWrites: true };
const connection = { host: "127.0.0.1", port: Number(process.argv[3]), user: ${JSON.stringify(USER)}, password: ${JSON.stringify(PASSWORD)}, database: "dev" };
const { handle, cautions = [] } = await record.impl.open({ ...call(), engine: "redshift", policy, connection });
const { results: [source] } = await record.impl.console.execute(handle, { statement: "SELECT A FROM T", page: { limit: 10, offset: 0 } }, call());
const { rows } = await source.next({ maxRows: 10, maxBytes: 1048576, measure: () => 1 });
await source.close();
await record.impl.close(handle, call());
console.log(JSON.stringify({ isRedshift: !cautions.some(({ id }) => id === "not-redshift"), rows }));
`,
    );
    const server = await fakeRedshift({
      auth: "digest",
      answer: (sql) =>
        sql === "SELECT A FROM T" ? { columns: [["a", 20]], rows: [["9223372036854775807"]] } : undefined,
    });
    expect(await runUnderNode(child, [bundle, String(server.port)], { heapMiB: 256, timeoutMs: 30_000 })).toEqual({
      isRedshift: true,
      rows: [["9223372036854775807"]],
    });
    await server.stop();
  },
  BOUND_MS,
);
