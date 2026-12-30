/**
 * The package's built bundle under Node.js with little memory, as Studio's released image runs it, reading large results
 * from a server that writes them as Firestore does. There a variable of a function that waits keeps its last value,
 * which Bun, that runs this suite, lets go of.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { staysTextWarning } from "@libredb/provider-sdk/calls";
import { buildPackage } from "../../build-steps.mjs";
import { answerJson, PROJECT, row, text } from "../helpers/document-server";

const BOUND_MS = 120_000;
/** The empty maps of one document, each the shortest text that takes the most memory. */
const MAPS = 1_000_000;

let scratch = "";
let server: Server;

/** Writes `count` elements around `value`, no faster than they are read. */
async function write(response: ServerResponse, count: number, value: string): Promise<void> {
  const element = JSON.stringify(row("c/a", { v: text("HERE") }), null, 2).split(
    JSON.stringify(text("HERE"), null, 2).replaceAll("\n", "\n      "),
  );
  if (element.length !== 2) throw new Error("the element has no place for the value");
  const parts = [Buffer.from(element[0]!), Buffer.from(value), Buffer.from(element[1]!)];
  for (let at = 0; at < count && !response.destroyed; at += 1) {
    response.write(at === 0 ? "[" : ",\n");
    for (const part of parts) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      if (!response.write(part)) await Promise.race([once(response, "drain"), once(response, "close")]);
    }
  }
  response.end("]");
}

/** A collection of texts, and one with a document of many empty maps. */
const writeTexts = (response: ServerResponse): Promise<void> =>
  write(response, 1_000, JSON.stringify(text("lorem ipsum ".repeat(5_000))));
const writeMaps = (response: ServerResponse): Promise<void> =>
  write(
    response,
    1,
    `{"arrayValue":{"values":[${Array(MAPS).fill('{\n            "mapValue": {\n            }\n          }').join(",")}]}}`,
  );

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "firestore-node-large-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url?.endsWith(":listCollectionIds") === true) return answerJson(response, { collectionIds: ["c"] });
      void (body.includes('"collectionId":"maps"') ? writeMaps(response) : writeTexts(response));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}, BOUND_MS);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, and prints what `people` read who run `statement` at once. */
const READS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, project, statement, people] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const env = { get: (name) => (name === "FIRESTORE_EMULATOR_HOST" ? "127.0.0.1:" + port : undefined) };
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env, socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "firestore", connectionId: "node-large", connection: { database: project },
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
  const { rowCount, warnings = [] } = await source.close();
  read.push([rows, rowCount, length, announced, ...warnings.map(({ message }) => message)]);
}
await impl.close(handle, context());
console.log(JSON.stringify(read));
`;

async function read(collection: string, people: number, space: number): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, READS);
  const { port } = server.address() as AddressInfo;
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const statement = `db.collection("${collection}").limit(1000)`;
  const command = [
    node,
    `--max-old-space-size=${space}`,
    file,
    entry,
    String(port),
    PROJECT,
    statement,
    String(people),
  ];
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
  "ten results of 60 MB that wait together are read in 96 MiB",
  async () => {
    const all = [1_000, 1_000, 60_000_000, 0];
    expect(await read("texts", 10, 96)).toEqual(Array(10).fill(all));
  },
  BOUND_MS,
);

test(
  "a document of a million empty maps is announced, and read in 160 MiB",
  async () => {
    expect(await read("maps", 1, 160)).toEqual([[1, 1, 3 * MAPS + 1, 1, staysTextWarning(["v"]).message]]);
  },
  BOUND_MS,
);
