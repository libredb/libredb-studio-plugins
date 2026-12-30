/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads documents and a source, and is refused
 * answers that would cost it its memory. Another child asks a server whose every answer is within its own bound for
 * more than their sum may be, and for rows of many fields. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { KEY } from "../helpers/credentials";
import { errorAnswer, type FakeServer, fakeServer, type Handler, OPENS } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
const HOSTILE = ["parts", "deep", "endless"];
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the index a request names. */
const hostile =
  (name: string): Handler =>
  (_, response) => {
    if (name === "parts") return { body: `{"results":[${"0,".repeat(7 * MIB)}0]}` };
    // Deeper than a parse that calls itself for each level can go.
    if (name === "deep") return { body: `{"results":${"[".repeat(DEEP)}${"]".repeat(DEEP)}}` };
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

const ROWS = 1_000;
/** One document of many fields among many of one: few values on the wire, and a million cells. */
const sparse = Array.from({ length: ROWS }, (_, id) =>
  id === 0 ? { id, ...Object.fromEntries(Array.from({ length: 990 }, (__, key) => [`k${key}`, 1])) } : { id },
);
/** Indexes whose settings are 12 MiB each, so the descriptions of all are more than one call may take. */
const LARGE_ONES = Array.from({ length: 8 }, (_, at) => `large${at}`);
const LARGE: Readonly<Record<string, Handler>> = {
  ...OPENS,
  "GET /indexes?limit=10001": { body: { results: LARGE_ONES.map((uid) => ({ uid })) } },
  ...Object.fromEntries(
    LARGE_ONES.flatMap((name): [string, Handler][] => [
      [`GET /indexes/${name}`, { body: { uid: name, primaryKey: "id" } }],
      [`GET /indexes/${name}/stats`, { body: {} }],
      [`GET /indexes/${name}/settings`, { body: `{"x":"${"x".repeat(12 * MIB)}"}` }],
      [`POST /indexes/${name}/documents/fetch`, { body: { results: [] } }],
    ]),
  ),
  "POST /indexes/sparse/documents/fetch": { body: { results: sparse } },
};

/** The answers for the index `name`, whose documents are asked for. */
const index = (name: string, fetch: Handler): Record<string, Handler> => ({
  [`GET /indexes/${name}`]: { body: { uid: name, primaryKey: "id", updatedAt: "now" } },
  [`POST /indexes/${name}/documents/fetch`]: fetch,
});

/** A document of just under the most values an answer may hold, each an object of one member. */
const listOf = (item: string): string => `[${`${item},`.repeat(489_999)}${item}]`;

let scratch = "";
let server: FakeServer;
let many: FakeServer;
let sums: FakeServer;
let wordy: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "meilisearch-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({
    ...capturedAnswers(VERSIONS.at(-1) ?? "1.60.2"),
    ...Object.assign({}, ...HOSTILE.map((name) => index(name, hostile(name)))),
  });
  sums = await fakeServer(LARGE);
  const words = "\\".repeat(15 * MIB);
  wordy = await fakeServer({
    ...OPENS,
    ...index("refused", errorAnswer(500, "internal", words)),
  });
  const holding = (item: string): Handler => ({ body: `{"results":[{"id":1,"list":${listOf(item)}}]}` });
  many = await fakeServer({
    ...OPENS,
    ...index("small", holding('{"a":1}')),
    ...index("numbered", holding('{"34":1}')),
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  await many.close();
  await sums.close();
  await wordy.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record: as the host does after admission, with Node's own lookup as the egress service. */
const OPENS_A_CHILD = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "meilisearch", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const READS = `${OPENS_A_CHILD}
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return rows;
};
const get = (index) => JSON.stringify({ documents: { index } });
const ids = (await read(get("types"))).map(([id]) => id);
const source = await impl.objects.source(handle, { path: ["types"], kind: "index" }, context());
const refused = [];
for (const name of ["parts", "endless", "deep"]) {
  refused.push(await read(get(name)).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how many of the large indexes are described, and how large the read of many fields is. */
const ASKS_MUCH = `${OPENS_A_CHILD}
const tree = await impl.objects.tree(handle, { action: "describeMany", container: [], kind: "index", limit: 10 }, context());
const described = [tree.details.length, tree.truncated?.reason];
const ids = Array.from({ length: 1000 }, (_, id) => id);
const statement = JSON.stringify({ documents: { index: "sparse", ids } });
const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
const { rows } = await result.next({ maxRows: 2000, maxBytes: 100000000, measure: () => 1 });
const read = [rows.length, result.columns.length];
await impl.close(handle, context());
console.log(JSON.stringify({ described, read }));
`;

/** Prints how a refusal of 15 MiB that each level of escapes doubles the work of is told. */
const QUOTES_LONG = `${OPENS_A_CHILD}
const statement = JSON.stringify({ documents: { index: "refused" } });
const run = impl.console.execute(handle, { statement, page: { limit: 5, offset: 0 } }, context());
const said = await run.then(() => "answered", ({ message }) => message);
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Prints how many small values a document was read with, and how one of as many that take ten times as much ends. */
const READS_MANY = `${OPENS_A_CHILD}
const read = async (index) => {
  const statement = JSON.stringify({ documents: { index } });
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
  const child = Bun.spawn([node, `--max-old-space-size=${space}`, file, entry, String(of.port), KEY], {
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

const TOO_LARGE = "One document here is more than one answer may hold: 32 MiB or 1,000,000 values.";

test(
  "the built bundle under Node.js opens a connection and reads rows and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      ids: [1, 2],
      parts: ["index", "settings", "statistics"],
      refused: [
        expect.stringContaining(TOO_LARGE),
        expect.stringContaining(TOO_LARGE),
        expect.stringContaining(TOO_LARGE),
      ],
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound do not cost the memory of their sum, and rows of many fields fit it",
  async () => {
    expect(await printed(ASKS_MUCH, sums)).toEqual({
      described: [
        expect.any(Number),
        expect.stringContaining("of the 8 indexes are described: the answers for the others are larger"),
      ],
      read: [1_000, 991],
    });
  },
  BOUND_MS,
);

test(
  "a text of the server of 15 MiB is not quoted, and costs neither the memory nor the time to look through it",
  async () => {
    expect(await printed(QUOTES_LONG, wordy)).toBe(
      "(the server's text was left out because it is longer than 65,536 characters).",
    );
  },
  BOUND_MS,
);

test(
  "a document of very many small values is read in little more memory than they take, and one of too many is refused",
  async () => {
    expect(await printed(READS_MANY, many, 64)).toEqual({
      items: 490_000,
      numbered: expect.stringContaining("One document here is more than one answer may hold"),
    });
  },
  BOUND_MS,
);
