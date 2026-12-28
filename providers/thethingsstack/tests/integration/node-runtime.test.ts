/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers and reads a list, one device and a source. The
 * child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { API_KEY } from "../helpers/api-key";
import { capturedAnswers } from "../helpers/captures";
import { type FakeServer, fakeServer } from "../helpers/fake-server";

const BOUND_MS = 120_000;

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "thethingsstack-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer(capturedAnswers("application"));
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** What the child runs: the calls the host makes after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "thethingsstack", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (request) => {
  const { results: [result] } = await impl.console.execute(handle, { statement: JSON.stringify(request), page: { unlimited: true } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  const at = result.columns.findIndex(({ name }) => name === "device_id");
  return rows.map((row) => row[at]);
};
const devices = await read({ read: "devices", application: "app1" });
const device = await read({ read: "device", application: "app1", device: "otaa-1" });
const source = await impl.objects.source(handle, { path: ["app1", "otaa-1"], kind: "device" }, context());
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, devices, device, parts: source.parts.map(({ id }) => id) }));
`;

test(
  "the built bundle under Node.js opens a connection and reads a list, a device and a source",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const program = path.join(scratch, "program.mjs");
    writeFileSync(program, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=256", program, entry, String(server.port), API_KEY], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      devices: ["abp-2", "abp-3", "abp-4", "abp-5", "is-only", "otaa-1"],
      device: ["otaa-1"],
      parts: ["registry", "network", "formatter"],
    });
  },
  BOUND_MS,
);
