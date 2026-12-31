/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record over TLS, reads rows that come in parts and a source, ends a statement,
 * and is sent messages that are broken or would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD, USER } from "../helpers/credentials";
import {
  type FakeAnswer,
  type FakeExasol,
  fakeExasol,
  type FakeSession,
  MATERIAL,
  oneText,
} from "../helpers/fake-exasol";
import { serverHead } from "../helpers/frames";

const BOUND_MS = 60_000;
const MIB = 1_048_576;
const N = { name: "N", type: "DECIMAL", precision: 18, scale: 0 };

/** Messages that are broken, or that state or send far more than the package takes. */
function hostile(name: string, { socket, send }: FakeSession): FakeAnswer {
  if (name === "garbage") send("no answer");
  if (name === "stated") socket.write(serverHead(2 ** 40));
  if (name === "endless") {
    // It stops at 100 MiB, so that a package that read on would fail here.
    let sent = 0;
    const more = (): void => {
      while (sent < 100 && !socket.destroyed) {
        sent += 1;
        socket.write(serverHead(MIB, sent === 1 ? 0x01 : 0x00));
        if (!socket.write(Buffer.alloc(MIB, " "))) return void socket.once("drain", more);
      }
    };
    more();
  }
  return "silent";
}

const answer = (sql: string, session: FakeSession): FakeAnswer | undefined => {
  if (sql === "select n from t") return { columns: [N], rows: Array.from({ length: 2_500 }, (_, at) => [at + 1]) };
  if (sql === "select slow") return "running";
  if (sql.includes("VIEW_TEXT")) return oneText("VIEW_TEXT", "CREATE VIEW S.V AS SELECT 1");
  const [, name] = /^select '(\w+)'$/.exec(sql) ?? [];
  return name === undefined ? undefined : hostile(name, session);
};

let scratch = "";
let server: FakeExasol;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "exasol-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeExasol({ answer });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { entry, port, user, password, caCert } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "exasol", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port, user, password }, tls: { mode: "verify-full", caCert },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement, runId) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 2000, offset: 100 }, runId }, context());
  const rows = [];
  for (let done = false; !done;) {
    const batch = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  await result.close();
  return rows;
};
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const rows = await read("select n from t");
const source = await impl.objects.source(handle, { path: ["S", "V"], kind: "view" }, context());
const broken = {};
for (const name of ["garbage", "stated", "endless"]) broken[name] = await ended(read("select '" + name + "'"));
const slow = ended(read("select slow", "run"));
await new Promise((resolve) => setTimeout(resolve, 200));
const cancelled = await impl.console.cancel(handle, { runId: "run" }, context());
const told = await slow;
await impl.close(handle, context());
console.log(JSON.stringify({
  bun: process.versions.bun ?? null, rows: [rows.length, rows[0], rows.at(-1)], source: source.parts[0].text,
  broken, cancelled, told, mib: Math.round(process.resourceUsage().maxRSS / 1024),
}));
`;

test(
  "the built bundle under Node.js",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const program = path.join(scratch, "program.mjs");
    const input = path.join(scratch, "input.json");
    writeFileSync(program, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    writeFileSync(
      input,
      JSON.stringify({ entry, port: server.port, user: USER, password: PASSWORD, caCert: MATERIAL.ca }),
    );
    const child = Bun.spawn([node, "--max-old-space-size=256", program, input], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    const found = JSON.parse(stdout) as { readonly mib: number };
    expect(found).toMatchObject({
      bun: null,
      rows: [2_000, [101], [2_100]],
      source: "CREATE VIEW S.V AS SELECT 1",
      broken: {
        garbage: expect.stringMatching(/^Exasol sent a message this package cannot read\./),
        stated: expect.stringContaining("more than the 80 MB this package takes"),
        endless: expect.stringContaining("more than the 80 MB this package takes"),
      },
      cancelled: { cancelled: true },
      told: "The server ended the statement, and nothing of it stays.",
    });
    expect(found.mib).toBeLessThan(400);
    expect(server.aborts()).toBe(1);
  },
  BOUND_MS,
);
