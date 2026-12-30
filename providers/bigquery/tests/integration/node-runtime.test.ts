/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child with little memory reads results from a server that answers as BigQuery does, at most 10 MB in a page but for one
 * row that is larger. There a variable of a function that waits keeps its last value, which Bun lets go of.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { pageText, wireRow } from "../helpers/scripted-result";

const BOUND_MS = 120_000;
const PAGE_BYTES = 10_000_000;
/** The rows of a statement and the length of their text, which a statement here names as `rows,length`. */
const RESULTS = { many: "100000,1000", one: "1,30000000" };

let scratch = "";
let server: Server;

/** Answers the page of `rows` rows that begins at row `from`, the job's name and the tokens saying all of it. */
function page(response: ServerResponse, job: string, from: number, most: number): void {
  const [total = 1, length = 1] = job.split("-").slice(1).map(Number);
  const text = "x".repeat(length);
  const rows: string[] = [];
  for (let bytes = 0, at = from; at < total && rows.length < most; at += 1) {
    const row = wireRow(at, text);
    bytes += row.length;
    if (rows.length > 0 && bytes > PAGE_BYTES) break;
    rows.push(row);
  }
  const next = from + rows.length;
  const before = { jobReference: { projectId: "p", jobId: job } };
  response.end(pageText(rows, { total, before, ...(next < total ? { token: String(next) } : {}) }));
}

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "bigquery-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "", "http://localhost");
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      if (request.method !== "POST") {
        if (pathname.endsWith("/datasets")) return void response.end("{}");
        const [token, most] = [searchParams.get("pageToken"), searchParams.get("maxResults")];
        return page(response, pathname.split("/").at(-1) ?? "", Number(token), Number(most));
      }
      const { query, maxResults } = JSON.parse(body) as { query: string; maxResults: number };
      page(response, `j-${query === "SELECT 1" ? "1-1" : query.replace(",", "-")}`, 0, maxResults);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}, BOUND_MS);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, and prints what `people` read who run `statement` at once. */
const READS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, statement, people] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const env = { get: (name) => (name === "BIGQUERY_EMULATOR_HOST" ? "127.0.0.1:" + port : undefined) };
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env, socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "bigquery", connectionId: "node-runtime",
  connection: { database: "my-proj", password: "ya29." + "a".repeat(40) },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const open = () => impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
const answers = await Promise.all(Array.from({ length: Number(people) }, open));
const read = [];
for (const { results: [source] } of answers) {
  let [rows, length, announced, done] = [0, 0, 0, false];
  while (!done) {
    const batch = await source.next({ maxRows: 1000, maxBytes: 1048576, measure: (row) => row[1].length, readsNextRowBytes: true });
    rows += batch.rows.length;
    for (const row of batch.rows) length += row[1].length;
    if (batch.nextRowBytes !== undefined) announced += 1;
    done = batch.done;
  }
  await source.close();
  read.push([rows, length, announced]);
}
await impl.close(handle, context());
console.log(JSON.stringify(read));
`;

async function read(statement: string, people: number, space: number): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, READS);
  const { port } = server.address() as AddressInfo;
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const command = [node, `--max-old-space-size=${space}`, file, entry, String(port), statement, String(people)];
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout);
}

test(
  "results of 100 MB of three people, whose first pages wait together, are read in 48 MiB",
  async () => {
    const all = [100_000, 100_000_000, 0];
    expect(await read(RESULTS.many, 3, 48)).toEqual([all, all, all]);
  },
  BOUND_MS,
);

test(
  "a row of 30 MB is announced, and read in little more memory than it takes",
  async () => {
    expect(await read(RESULTS.one, 1, 96)).toEqual([[1, 30_000_000, 1]]);
  },
  BOUND_MS,
);
