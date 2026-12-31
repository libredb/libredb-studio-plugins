/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record, reads messages, a tree and a source, and is refused a topic whose
 * settings let messages go. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { batchEntry } from "../helpers/batch";
import { TOKEN } from "../helpers/credentials";
import { type FakePulsar, fakePulsar } from "../helpers/pulsar-server";

const BOUND_MS = 120_000;
let scratch = "";
let server: FakePulsar;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "pulsar-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakePulsar({
    topics: {
      "acme/shop/orders": {
        ledgers: [["9007199254740993", [{ body: "one" }, batchEntry([{ value: "two" }, { value: "üç" }])]]],
      },
      "acme/shop/short": { retention: { retentionTimeInMinutes: 0, retentionSizeInMB: 0 } },
    },
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: new AbortController().signal, env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "pulsar", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (messages) => {
  const statement = JSON.stringify({ messages });
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return rows;
};
const rows = (await read({ topic: "acme/shop/orders" })).map((row) => [row[0], row[4]]);
const last = (await read({ topic: "acme/shop/orders", from: "last", limit: 1 })).map((row) => row[4]);
const refused = await read({ topic: "acme/shop/short" }).then(() => "answered", ({ message }) => message);
const container = ["acme", "shop"];
const { objects } = await impl.objects.tree(handle, { action: "list", container, kind: "topic" }, context());
const source = await impl.objects.source(handle, { path: [...container, "orders"], kind: "topic" }, context());
await impl.close(handle, context());
console.log(JSON.stringify({
  bun: process.versions.bun ?? null, rows, last, refused,
  objects: objects.map(({ name }) => name), parts: source.parts.map(({ id }) => id),
}));
`;

test(
  "the built bundle under Node.js opens a connection and reads messages, a tree and a source",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(server.port), TOKEN], {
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
    const id = "9007199254740993";
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      rows: [
        [`${id}:0`, "one"],
        [`${id}:1:0`, "two"],
        [`${id}:1:1`, "üç"],
      ],
      last: ["üç"],
      refused: expect.stringContaining('To read it all the same, add "mayOpen": true.'),
      objects: ["orders", "short"],
      parts: ["storage", "subscriptions", "settings", "schema"],
    });
  },
  BOUND_MS,
);
