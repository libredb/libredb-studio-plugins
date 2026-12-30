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
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { errorAnswer, type FakeServer, fakeServer, type Handler, OPENS } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the database a request names. */
const hostile =
  (name: string): Handler =>
  (_, response) => {
    if (name === "parts") return { body: `{"docs":[${"0,".repeat(7 * MIB)}0]}` };
    // Deeper than a parse that calls itself for each level can go.
    if (name === "deep") return { body: `{"docs":[{"d":${"[".repeat(DEEP)}${"]".repeat(DEEP)}}]}` };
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

const wide = Object.fromEntries(Array.from({ length: 1_000 }, (_, at) => [`k${at}`, null]));
/** Three answers of 12 MiB to one call, and rows of many fields. */
const large = `{"indexes":[],"x":"${"x".repeat(12 * MIB)}"}`;
const LARGE: Readonly<Record<string, Handler>> = {
  ...OPENS,
  ...Object.fromEntries(["", "/_security", "/_index"].map((path) => [`GET /sum${path}`, { body: large }])),
  "POST /wide/_find": { body: { docs: [wide, ...Array.from({ length: 499 }, () => ({ k0: 1 }))], bookmark: "b" } },
};

/** A document of just under the most values an answer may hold, each an object of one member. */
const listOf = (item: string): string => `[${`${item},`.repeat(489_999)}${item}]`;

let scratch = "";
let server: FakeServer;
let many: FakeServer;
let sums: FakeServer;
let wordy: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "couchdb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({
    ...capturedAnswers(VERSIONS.at(-1) ?? ""),
    ...Object.fromEntries(["parts", "deep", "endless"].map((name) => [`POST /${name}/_find`, hostile(name)])),
  });
  sums = await fakeServer(LARGE);
  const words = "\\".repeat(15 * MIB);
  wordy = await fakeServer({
    ...OPENS,
    "POST /refused/_find": errorAnswer(500, "error", words),
    "POST /warned/_find": { body: { docs: [], bookmark: "nil", warning: words } },
    "POST /written/_bulk_docs": { status: 201, body: [{ id: "a", error: "forbidden", reason: words }] },
  });
  const holding = (item: string): Handler => ({
    body: `{"docs":[{"_id":"a","list":${listOf(item)}}],"bookmark":"nil"}`,
  });
  many = await fakeServer({
    ...OPENS,
    "POST /small/_find": holding('{"a":1}'),
    "POST /numbered/_find": holding('{"34":1}'),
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
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "couchdb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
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
const find = (db) => JSON.stringify({ find: { db, selector: {} } });
const ids = (await read(JSON.stringify({ view: { db: "shop", design: "main", view: "by_type" } }))).map(([id]) => id);
const source = await impl.objects.source(handle, { path: ["shop", "_all_docs"], kind: "documents" }, context());
const [[deep]] = await read(find("deep"));
const refused = [];
for (const db of ["parts", "endless"]) {
  refused.push(await read(find(db)).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids, parts: source.parts.map(({ id }) => id), deep: typeof deep, refused }));
`;

/** Prints how each call ends. */
const ASKS_MUCH = `${OPENS_A_CHILD}
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const source = await ended(impl.objects.source(handle, { path: ["sum", "_all_docs"], kind: "documents" }, context()));
const statement = JSON.stringify({ find: { db: "wide", selector: {} } });
const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
let rows = 0;
for (let pull = 0; pull < 20; pull += 1) rows += (await result.next({ maxRows: 500, maxBytes: 64000000, measure: () => 1 })).rows.length;
await result.close();
await impl.close(handle, context());
console.log(JSON.stringify({ source, rows }));
`;

/** Prints how a refusal, a row and a warning of 15 MiB that each level of escapes doubles the work of are told. */
const QUOTES_LONG = `${OPENS_A_CHILD}
const said = [];
for (const db of ["refused", "warned"]) {
  const statement = JSON.stringify({ find: { db, selector: {} } });
  const run = impl.console.execute(handle, { statement, page: { limit: 5, offset: 0 } }, context());
  said.push(await run.then(({ warnings }) => warnings[0].message, ({ message }) => message));
}
const statement = JSON.stringify({ put: { db: "written", doc: {} } });
const write = impl.console.execute(handle, { statement, page: { limit: 5, offset: 0 } }, context());
said.push(await write.then(() => "answered", ({ message }) => message));
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Prints how many small values a document was read with, and how one of as many that take ten times as much ends. */
const READS_MANY = `${OPENS_A_CHILD}
const read = async (db) => {
  const statement = JSON.stringify({ find: { db, selector: {} } });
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
  "the built bundle under Node.js opens a connection and reads rows and a source, and refuses hostile answers",
  async () => {
    const found = await printed(READS, server);
    expect(found).toMatchObject({
      ...{ bun: null, ids: ["o/1", "o/2", "p1", "p2"], deep: "object" },
      parts: ["database", "security", "indexes", "sampled"],
      refused: Array.from({ length: 2 }, () => expect.stringContaining("One document alone is more than one answer")),
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound cost not the memory of their sum, and rows of many fields are read in bounded parts",
  async () => {
    expect(await printed(ASKS_MUCH, sums)).toEqual({
      source: "The answers to this call are larger than 32 MiB together, the most one call may take.",
      rows: 10_000,
    });
  },
  BOUND_MS,
);

test(
  "a text of the server of 15 MiB is not quoted, and costs neither the memory nor the time to look through it",
  async () => {
    const long = expect.stringContaining("(the server's text is longer than 64 KiB and is not shown)");
    expect(await printed(QUOTES_LONG, wordy)).toEqual([long, long, long]);
  },
  BOUND_MS,
);

test(
  "a document of very many small values is read in little more memory than they take, and one of too many is refused",
  async () => {
    expect(await printed(READS_MANY, many, 64)).toEqual({
      items: 490_000,
      numbered: expect.stringContaining("One document alone is more than one answer may hold"),
    });
  },
  BOUND_MS,
);
