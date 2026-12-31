/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads documents and a source, and is refused
 * answers that would cost it its memory. Another child asks a server whose every answer is within its own bound for
 * what only their sum, or work on each pair of their members, would cost. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler, ok } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** A refusal whose words are escapes and nothing else, half as long once they are parsed. */
const WORDY = `{"responseHeader":{"status":400},"error":{"msg":"${"\\".repeat(30 * MIB)}","code":400}}`;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the collection a request names. */
const hostile: Handler = ({ name }, response) => {
  if (name === "parts") return { body: `{"response":[${"0,".repeat(7 * MIB)}0]}` };
  if (name === "wordy") return { status: 400, body: WORDY };
  if (name === "deep") return { body: `{"response":${"[".repeat(7 * MIB)}` };
  response.writeHead(200, { "content-type": "application/json" });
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

const responseHeader = { status: 0 };
const FIELDS = 150_000;
const named = (count: number) => Array.from({ length: count }, (_, at) => `k${at}`);
/** A text nobody asked for: it brings a call to the bound of its sum after few answers, and costs no time to parse. */
const padding = "x".repeat(8 * MIB);
const manyFields = JSON.stringify({
  responseHeader,
  padding,
  fields: named(FIELDS).map((name) => ({ name, type: "string" })),
});
const manyInIndex = JSON.stringify({
  responseHeader,
  fields: Object.fromEntries(named(FIELDS).map((name) => [name, { type: "s" }])),
});
/** What `/tables` of a SolrCloud is told of each collection. */
const padded = JSON.stringify({ responseHeader, padding });
const wide = JSON.stringify({
  responseHeader,
  response: {
    numFound: 1,
    docs: [Object.fromEntries(named(1_000).map((name) => [name, 1])), ...Array.from({ length: 9_999 }, () => ({}))],
  },
});
/** Each answer within its own bound: 200 collections of `FIELDS` fields, a size for each, both padded, and the most
 * cells one request makes. */
const LARGE: Readonly<Record<string, Handler>> = {
  ...capturedAnswers("10.1.0 cloud"),
  collections: ok({ collections: named(200) }),
  uniqueKey: ok({ uniqueKey: "id" }),
  fields: { body: manyFields },
  indexFields: { body: manyInIndex },
  collectionSize: { body: padded },
  select: ({ name }) => (name === "wide" ? { body: wide } : ok({ response: { numFound: 1, docs: [] } })),
};

/** A document of just under the most values an answer may hold, each an object of one member. */
const listOf = (item: string): string => `[${`${item},`.repeat(489_999)}${item}]`;

let scratch = "";
let server: FakeServer;
let many: FakeServer;
let large: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "solr-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const captured = capturedAnswers("10.1.0 cloud");
  const replay = captured.select as Extract<Handler, (...args: never[]) => unknown>;
  server = await fakeServer({
    ...captured,
    select: (request, response) => (request.name === "types" ? replay(request, response) : hostile(request, response)),
  });
  large = await fakeServer(LARGE);
  const holding = (item: string): string =>
    `{"responseHeader":{"status":0},"response":{"numFound":1,"docs":[{"id":"a","list":${listOf(item)}}]},"nextCursorMark":"*"}`;
  many = await fakeServer({
    ...captured,
    uniqueKey: ok({ uniqueKey: "id" }),
    select: ({ name }) => ({ body: holding(name === "small" ? '{"a":1}' : '{"34":1}') }),
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  await many.close();
  await large.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record: as the host does after admission, with Node's own lookup as the egress service. */
const OPENS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "solr", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const READS = `${OPENS}
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  const at = result.columns.findIndex(({ name }) => name === "id");
  return rows.map((row) => row[at]);
};
const ids = await read(JSON.stringify({ query: { collection: "types", query: "*:*", sort: "id asc", limit: 10 } }));
const source = await impl.objects.source(handle, { path: ["types"], kind: "collection" }, context());
const refused = [];
for (const collection of ["parts", "deep", "endless", "wordy"]) {
  const statement = JSON.stringify({ query: { collection, limit: 1 } });
  refused.push(await read(statement).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how each call ends, and how long the description took. */
const ASKS_MUCH = `${OPENS}
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const many = await ended(impl.objects.tree(handle, { action: "describeMany", container: [], kind: "collection" }, context()));
const panel = await ended(impl.monitoring.panel(handle, { panel: "tables" }, context()));
const started = performance.now();
const { detail } = await impl.objects.tree(handle, { action: "describe", path: ["keys"], kind: "collection" }, context());
const ms = performance.now() - started;
const statement = JSON.stringify({ query: { collection: "wide", limit: 10000 } });
const wide = await ended(impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context()));
await impl.close(handle, context());
console.log(JSON.stringify({ many, panel, columns: detail.columns.length, ms, wide }));
`;

/** Prints how many small values a document was read with, and how one of as many that take ten times as much ends. */
const READS_MANY = `${OPENS}
const read = async (collection) => {
  const statement = JSON.stringify({ query: { collection, query: "*:*" } });
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
  await result.close();
  return rows[0].find(Array.isArray).length;
};
const items = await read("small");
const numbered = await read("numbered").catch(({ message }) => message);
await impl.close(handle, context());
console.log(JSON.stringify({ items, numbered }));
`;

/** Runs `program` in a Node.js child against `of`, and answers what it printed. */
async function printed(program: string, of: FakeServer, space = 256): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, `--max-old-space-size=${space}`, file, entry, String(of.port), USER, PASSWORD], {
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
  "the built bundle under Node.js opens a connection and reads documents and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      ids: ["c1", "c2", "cv", "full", "parent", "sparse"],
      parts: ["schema", "state"],
      refused: [
        "The answer holds more than 1,000,000 values, the most one request may take. Ask for fewer documents with limit, or for fewer fields with fields.",
        "The answer nests deeper than 64 levels, the most one request may take. Leave the nested field out with fields.",
        "The answer is larger than 32 MiB, the most one request may take. Ask for fewer documents with limit, or for fewer fields with fields.",
        "(the server's text was left out because it is longer than 65,536 characters)",
      ],
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound cost neither the memory of their sum nor the time of their square",
  async () => {
    const asked = (await printed(ASKS_MUCH, large)) as { readonly ms: number };
    const over = "The answers to this call are larger than 64 MiB together, the most one call may take.";
    expect(asked).toMatchObject({ many: over, panel: over, columns: FIELDS, wide: "answered" });
    expect(asked.ms).toBeLessThan(10_000);
  },
  BOUND_MS,
);

test(
  "a document of very many small values is read in little more memory than they take, and one of too many is refused",
  async () => {
    expect(await printed(READS_MANY, many, 64)).toEqual({
      items: 490_000,
      numbered: expect.stringContaining("The answer holds more than 1,000,000 values"),
    });
  },
  BOUND_MS,
);
