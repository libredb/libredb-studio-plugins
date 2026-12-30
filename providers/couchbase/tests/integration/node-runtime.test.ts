/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child with less memory than the results take reads them, and drops the rows of a write nobody wants. On Node a
 * variable of an async function keeps its last value while the function waits, which this would show.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { QUERY_PATH, type ScriptedServer, startScriptedServer } from "../helpers/scripted-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const OLD_SPACE_MIB = 96;

/** An answer of `count` rows, written as fast as they are read and never past what is taken. */
function flowing(response: ServerResponse, count: number, row: string): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.write('{"signature": {"note":"string"}, "results": [');
  let sent = 0;
  const more = (): void => {
    while (sent < count && !response.destroyed) {
      sent += 1;
      if (!response.write(sent === count ? row : `${row},`)) return void response.once("drain", more);
    }
    response.end('], "status": "success", "metrics": {}}');
  };
  more();
}

const row = (length: number): string => `{"note":"${"n".repeat(length)}"}`;
const SMALL = 400_000;
const LARGE = 40;

let scratch = "";
let server: ScriptedServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "couchbase-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await startScriptedServer();
  server.route = (request) => {
    if (request.path === "/pools/default/nodeServices") return { json: server.nodeServices("127.0.0.1") };
    if (request.path !== QUERY_PATH) return { json: {} };
    const { statement } = JSON.parse(request.body) as { statement: string };
    return {
      write: (response) =>
        statement.includes("large") ? flowing(response, LARGE, row(10 * MIB)) : flowing(response, SMALL, row(1_000)),
    };
  };
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = (ms = 60000) => ({
  deadline: Date.now() + ms, signal: AbortSignal.timeout(60000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "couchbase", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user: "u", password, database: "travel" },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const started = async (statement, ms) =>
  (await impl.console.execute(handle, { statement, page: { unlimited: true } }, context(ms))).results[0];
const read = async (statement) => {
  const source = await started(statement);
  let count = 0;
  for (let done = false; !done;) {
    done = await source.next({ maxRows: 1000, maxBytes: 1048576, measure: () => 1 }).then((batch) => {
      count += batch.rows.length;
      return batch.done;
    });
  }
  return { count, end: await source.close() };
};
const small = await read("SELECT small");
const large = await read("SELECT large");
// Twice as long as the runtime's longest timer, which one longer would end at once.
const dropped = await (await started("UPDATE large", 2 ** 32)).close();
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, small, large, dropped }));
`;

test(
  "the built bundle under Node.js reads results of 400 MB in an old space of 96 MiB, of small rows and of large ones",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn(
      [node, `--max-old-space-size=${OLD_SPACE_MIB}`, file, entry, String(server.port), randomUUID()],
      { stdout: "pipe", stderr: "pipe", timeout: 90_000 },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      small: { count: SMALL, end: { rowCount: SMALL } },
      large: { count: LARGE, end: { rowCount: LARGE } },
      dropped: { rowCount: LARGE },
    });
  },
  BOUND_MS,
);
