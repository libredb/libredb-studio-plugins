/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads entities, messages and a blob, and is
 * refused answers that would cost it its memory. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { bodyOf, CAPTURES } from "../helpers/captures";
import { KEY } from "../helpers/credentials";
import { type FakeAzure, fakeAzure, type Handler } from "../helpers/fake-azure";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

const endless =
  (type: string): Handler =>
  (_request, response) => {
    response.writeHead(200, { "content-type": type });
    const piece = "x".repeat(MIB);
    let sent = 0;
    const more = (): void => {
      for (; sent < ENDLESS_MIB && !response.destroyed;) {
        sent += 1;
        if (!response.write(piece)) return void response.once("drain", more);
      }
      response.end();
    };
    more();
    return undefined;
  };

const list = (inner: string): string => `<EnumerationResults><Blobs>${inner}</Blobs></EnumerationResults>`;
/** Answers of the largest size that is taken, each made to cost the most it can, by the name of what is asked for. */
const TABLES: Readonly<Record<string, Handler>> = {
  types: { headers: CAPTURES.entities.headers, body: bodyOf(CAPTURES.entities) },
  values: { body: `{"value":[{"a":[${"0,".repeat(7 * MIB)}0]}]}` },
  deep: { body: `{"value":${"[".repeat(7 * MIB)}` },
  endless: endless("application/json"),
  late: ({ query }, response) => {
    if (query.includes("NextPartitionKey")) return { body: '{"value":[{"PartitionKey":"p","RowKey":"r"}]}' };
    response.setHeader("x-ms-continuation-NextPartitionKey", "1!4!cA--");
    setTimeout(() => response.end('{"value":[]}'), 400);
    return undefined;
  },
  empty: { body: `{"value":[${"{},".repeat(400_000)}{}]}` },
  names: {
    body: `{"value":[{"PartitionKey":"p","RowKey":"r",${Array.from({ length: 300_000 }, (_, at) => `"k${at}":1`).join()}}]}`,
  },
};
const CONTAINERS: Readonly<Record<string, Handler>> = {
  trial: { body: list("<Blob><Name>a/1.csv</Name></Blob>") },
  elements: { body: list("<Blob><Name>a</Name></Blob>".repeat(MIB / 2)) },
  metadata: {
    body: list(`<Blob><Name>a</Name><Metadata>${"<k/>".repeat(3 * MIB)}</Metadata></Blob>`),
  },
  deep: { body: "<a>".repeat(5 * MIB) },
  endless: endless("application/xml"),
};

const by =
  (answers: Readonly<Record<string, Handler>>): Handler =>
  (request, response) => {
    const handler = answers[/^\/([a-z]+)/.exec(request.path)?.[1] ?? ""];
    return typeof handler === "function" ? handler(request, response) : handler;
  };

let scratch = "";
let server: FakeAzure;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "azurestorage-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeAzure({
    containers: {
      headers: { server: "Azurite-Blob/3.38.0" },
      body: "<EnumerationResults><Containers/></EnumerationResults>",
    },
    entities: by(TABLES),
    blobs: by(CONTAINERS),
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record: as the host does after admission, with Node's own lookup as the egress service. */
const OPENS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const open = (more) => impl.open({
  ...context(), engine: "azurestorage", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), password }, ...more,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const { handle } = await open({});
const read = async (request) => {
  const answer = await impl.console.execute(handle, { statement: JSON.stringify(request), page: { limit: 501, offset: 0 } }, context());
  const [result] = answer.results;
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return rows;
};
const tried = (request) => read(request).then((rows) => rows.length, ({ message }) => message);
`;

const READS = `${OPENS}
const entities = (await read({ entities: { table: "types" } })).length;
const messages = (await read({ messages: { queue: "jobs" } })).length;
const blob = ["trial/a/1.csv"];
const stat = await impl.objects.content(handle, { action: "stat", path: blob, kind: "blob" }, context());
const overTls = await open({ tls: { mode: "require" } }).then(() => "opened", ({ message }) => message);
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, entities, messages, bytes: stat.size, overTls }));
`;

/**
 * A run whose first answers are empty and slow, as those of a filter that matches nothing. Its clock moves on by 30
 * seconds while the first is out, so what is left for the next one is less than a request may take.
 */
const LATE = `${OPENS}
const now = performance.now.bind(performance);
const reading = tried({ entities: { table: "late" } });
setTimeout(() => { performance.now = () => now() + 30000; }, 100);
console.log(JSON.stringify(await reading));
await impl.close(handle, context());
`;

/** Prints what each costly answer ended in. */
const HOSTILE = `${OPENS}
const said = {};
for (const table of ["values", "deep", "endless", "empty", "names"]) said[table] = await tried({ entities: { table } });
for (const container of ["elements", "metadata", "deep", "endless"]) said["blobs, " + container] = await tried({ blobs: { container } });
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Runs \`program\` in a Node.js child, and answers what it printed. */
async function printed(program: string): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(server.port), KEY], {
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
  return JSON.parse(stdout);
}

test(
  "the built bundle under Node.js opens a connection and reads entities, messages and a blob",
  async () => {
    expect(await printed(READS)).toEqual({
      bun: null,
      entities: JSON.parse(bodyOf(CAPTURES.entities).toString("utf8")).value.length,
      messages: 7,
      bytes: 17,
      overTls:
        "The port answers without TLS, or with one that does not fit. For a server without TLS choose SSL mode disable.",
    });
  },
  BOUND_MS,
);

test(
  "and goes on with a run that has less time left than one request may take",
  async () => {
    expect(await printed(LATE)).toBe(1);
  },
  BOUND_MS,
);

test(
  "and refuses the answers that would cost the process its memory",
  async () => {
    expect(await printed(HOSTILE)).toEqual({
      values:
        "The answer holds more than 1,000,000 values, the most one request may take. Set a smaller limit, or name the properties in select.",
      deep: "The server's answer is not one of Azure's table service. Check Host and Port.",
      endless:
        "The answer is larger than 20 MiB, the most one request may take. Set a smaller limit, or name the properties in select.",
      empty: 501,
      names: "The server's answer is not one of Azure's table service. Check Host and Port.",
      "blobs, elements":
        "The answer holds more than 120,000 parts, the most one request may take. Set a smaller limit.",
      "blobs, metadata":
        "The answer holds more than 120,000 parts, the most one request may take. Set a smaller limit.",
      "blobs, deep": "The server's answer is not one of Azure's blob service. Check Host and Port.",
      "blobs, endless": "The answer is larger than 16 MiB, the most one request may take. Set a smaller limit.",
    });
  },
  BOUND_MS,
);
