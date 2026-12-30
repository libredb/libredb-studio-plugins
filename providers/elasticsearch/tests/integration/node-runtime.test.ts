/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child with little old space opens the record against a scripted cluster and reads results larger than that space.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { type ScriptedServer, startScriptedServer } from "../helpers/scripted-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;

const SPELLED = {
  elasticsearch: ['{"columns":[{"name":"n","type":"long"},{"name":"t","type":"text"}],"rows":[', "]}"],
  opensearch: ['{"schema":[{"name":"n","type":"long"},{"name":"t","type":"text"}],"datarows":[', '],"status":200}'],
} as const;

/** What a statement answers in one page: how many pieces of which rows. */
const RESULTS: Readonly<Record<string, readonly [pieces: number, piece: string]>> = {
  "SELECT 1": [0, ""],
  "160 MiB of rows of 1 KiB": [160, `[1,"${"x".repeat(1_000)}"],`.repeat(1_024)],
  "two million small rows": [200, '[1,"a"],'.repeat(10_000)],
  "one row of 40 MiB": [1, `[1,"${"x".repeat(40 * MIB)}"],`],
};

/** Writes the answer of `statement` no faster than it is read. */
function answered(response: ServerResponse, [start, end]: readonly [string, string], statement: string): void {
  const [pieces, piece] = RESULTS[statement]!;
  response.writeHead(200, { "content-type": "application/json" });
  response.write(start);
  let sent = 0;
  const more = (): void => {
    while (sent < pieces && !response.destroyed) {
      sent += 1;
      if (!response.write(piece)) return void response.once("drain", more);
    }
    response.end(`[2,"last"]${end}`);
  };
  more();
}

let scratch = "";
let server: ScriptedServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "elasticsearch-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await startScriptedServer();
  server.route = ({ path: target, body }) => {
    const { query } = JSON.parse(body) as { query: string };
    const spelled = SPELLED[target.startsWith("/_plugins") ? "opensearch" : "elasticsearch"];
    return { write: (response) => answered(response, spelled, query) };
  };
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does, with Node's own lookup as the egress service, and reads as Studio's pages do. */
const READS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, engine] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine, connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port) },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement, most) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  let count = 0;
  let last;
  for (let done = false; !done && count < most;) {
    const batch = await result.next({ maxRows: Math.min(1000, most - count), maxBytes: 33554432, measure: () => 1 });
    count += batch.rows.length;
    last = batch.rows.at(-1) ?? last;
    done = batch.done;
  }
  return { count, last: last[1].slice(0, 4), end: await result.close() };
};
const pages = await Promise.all(Array.from({ length: 6 }, () => read("160 MiB of rows of 1 KiB", 500)));
const found = {
  pages: pages.map(({ count }) => count),
  wide: await read("160 MiB of rows of 1 KiB", Infinity),
  small: await read("two million small rows", Infinity),
  large: await read("one row of 40 MiB", Infinity).then(() => "answered", ({ message }) => message),
};
await impl.close(handle, context());
console.log(JSON.stringify(found));
`;

test.each(["elasticsearch", "opensearch"] as const)(
  "the built %s bundle reads results larger than its memory under Node.js",
  async (engine) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, `${engine}.mjs`);
    writeFileSync(file, READS);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=96", file, entry, String(server.port), engine], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect({ exitCode, stderr: stderr.slice(0, 500) }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      pages: [500, 500, 500, 500, 500, 500],
      wide: { count: 163_841, last: "last", end: { rowCount: 163_841 } },
      small: { count: 2_000_001, last: "last", end: { rowCount: 2_000_001 } },
      large: "One row of the result is larger than 32 MiB and cannot be read here. Select fewer columns.",
    });
  },
  BOUND_MS,
);
