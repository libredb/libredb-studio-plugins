/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * the child loads the bundle, opens its record with an egress service that refuses, and prints what the service was
 * asked for and what the open rejected with. The bundle dials Cloudflare's API alone, so no stand-in can answer it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { ACCOUNT_ID, DATABASE_ID } from "../helpers/served";

const BOUND_MS = 120_000;

let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "d1-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the built bundle loads under Node.js and asks the egress service for api.cloudflare.com alone",
  () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the bundle under Node.js");
    const child = path.join(scratch, "child.mjs");
    const connection = { accountId: ACCOUNT_ID, database: DATABASE_ID, password: crypto.randomUUID() };
    writeFileSync(
      child,
      `import record from ${JSON.stringify(pathToFileURL(path.join(scratch, "out", "dist", "index.mjs")).href)};
const asked = [];
const refusal = new Error("refused by the egress service");
const socketEgress = { lookup: (host) => { asked.push(host); throw refusal; } };
const policy = { readOnly: false, sendsStatements: true, refuseWrites: false };
const ctx = { deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000), socketEgress, policy, connection: ${JSON.stringify(connection)} };
const same = await record.impl.open(ctx).then(() => false, (error) => error === refusal);
console.log(JSON.stringify({ asked, same }));
`,
    );
    const run = Bun.spawnSync([node, "--max-old-space-size=256", child], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(run.stderr.toString()).toBe("");
    expect(JSON.parse(run.stdout.toString())).toEqual({ asked: ["api.cloudflare.com"], same: true });
  },
  BOUND_MS,
);
