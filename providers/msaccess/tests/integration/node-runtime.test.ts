/**
 * The package as Studio's released image runs it: the built bundle under Node.js, in a folder that is a symbolic link,
 * as an installed package can be. The host is a child with a memory limit and a time, and ends by itself.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { fixture } from "../helpers/fixtures";

const BOUND_MS = 60_000;
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "msaccess-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "built"), metafile: undefined });
  symlinkSync(path.join(scratch, "built"), path.join(scratch, "installed"), "dir");
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const HOST = `
import { pathToFileURL } from "node:url";
const [, , entry, file] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({ deadline: Date.now() + 20000, signal: new AbortController().signal, env: { get: (name) => process.env[name] } });
const { handle, serverVersion } = await impl.open({ ...context(), connection: {}, admittedFile: file });
const { results: [result] } = await impl.console.execute(
  handle, { statement: '{"read": "Orders", "columns": ["Id", "Amount"]}', page: { unlimited: true } }, context(),
);
let rows = [];
for (let done = false; !done;) {
  const batch = await result.next({ maxRows: 500, maxBytes: 1e6, measure: () => 1 });
  rows = rows.concat(batch.rows);
  done = batch.done;
}
const { rowCount } = await result.close();
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, serverVersion, last: rows.at(-1), rowCount }));
`;

test(
  "the built package reads a file under Node.js from behind a symbolic link",
  async () => {
    const host = path.join(scratch, "host.mjs");
    writeFileSync(host, HOST);
    const entry = path.join(scratch, "installed", "dist", "index.mjs");
    // Without this flag Node itself takes the real path of what it imports, and the package never sees the link.
    const flags = ["--preserve-symlinks", "--max-old-space-size=256"];
    const child = Bun.spawn(["node", ...flags, host, entry, fixture("orders-2019.accdb")], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      serverVersion: "Access 2019 (ACE 17)",
      last: [600, "599.0599"],
      rowCount: 600,
    });
  },
  BOUND_MS,
);
