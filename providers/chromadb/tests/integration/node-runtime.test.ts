/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads records and a source, and is refused
 * answers that would cost it its memory. Another child asks a server whose every answer is within its own bound for
 * what only their sum, or the cells their rows would make, would cost. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import {
  DATABASE,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  OPENS,
  TENANT,
} from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
const HOSTILE = ["parts", "deep", "endless"];
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the collection a request names. */
const hostile =
  (name: string): Handler =>
  (_, response) => {
    if (name === "parts") return { body: `{"ids":[${"0,".repeat(7 * MIB)}0]}` };
    // Deeper than a parse that calls itself for each level can go.
    if (name === "deep") return { body: `{"ids":${"[".repeat(DEEP)}${"]".repeat(DEEP)}}` };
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

/** The answers that name the collection `name`, whose records are asked for under an id of its own. */
const collection = (at: number, name: string, answers: Readonly<Record<string, Handler>>): Record<string, Handler> => {
  const id = `00000000-0000-4000-8000-0000000001${String(at).padStart(2, "0")}`;
  return {
    [`GET ${DATABASE}/collections/${name}`]: { body: { id, name } },
    ...Object.fromEntries(
      Object.entries(answers).map(([route, answer]) => [`POST ${DATABASE}/collections/${id}/${route}`, answer]),
    ),
  };
};

const ROWS = 10_000;
/** One record of many keys among many of none: few values on the wire, and ten million cells. */
const sparse = {
  ids: [Array.from({ length: ROWS }, (_, at) => `r${at}`)],
  metadatas: [
    Array.from({ length: ROWS }, (_, at) =>
      at === 0 ? Object.fromEntries(Array.from({ length: 990 }, (__, key) => [`k${key}`, 1])) : null,
    ),
  ],
};
/** Three databases whose collections are 12 MiB each. */
const DATABASES = ["one", "two", "three"];
const LARGE: Readonly<Record<string, Handler>> = {
  ...OPENS,
  [`GET ${TENANT}/databases?limit=1001`]: { body: DATABASES.map((name) => ({ name })) },
  ...Object.fromEntries(
    DATABASES.map((name) => [
      `GET ${TENANT}/databases/${name}/collections?limit=5001`,
      { body: `[{"x":"${"x".repeat(12 * MIB)}"}]` },
    ]),
  ),
  ...collection(0, "sparse", { query: { body: sparse } }),
};

/** A part of 250 records with their embeddings, just under the most values an answer may hold. */
const vector = `[${Array.from({ length: 3_980 }, () => "0.5").join(",")}]`;
const ids = Array.from({ length: 250 }, (_, at) => `"r${at}"`);
const embedded = `{"ids":[${ids.join(",")}],"embeddings":[${ids.map(() => vector).join(",")}]}`;

let scratch = "";
let server: FakeServer;
let many: FakeServer;
let sums: FakeServer;
let wordy: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "chromadb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({
    ...capturedAnswers(VERSIONS.at(-1) ?? ""),
    ...Object.assign({}, ...HOSTILE.map((name, at) => collection(at, name, { get: hostile(name) }))),
  });
  sums = await fakeServer(LARGE);
  const words = "\\".repeat(15 * MIB);
  wordy = await fakeServer({
    ...OPENS,
    ...collection(0, "refused", { get: errorAnswer(500, "InternalError", words) }),
  });
  many = await fakeServer({ ...OPENS, ...collection(0, "embedded", { get: { body: embedded } }) });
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
  ...context(), engine: "chromadb", connectionId: "node-runtime",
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
const get = (collection) => JSON.stringify({ get: { collection } });
const ids = (await read(get("docs"))).map(([id]) => id);
const source = await impl.objects.source(handle, { path: ["default_database", "docs"], kind: "collection" }, context());
const refused = [];
for (const name of ["parts", "endless", "deep"]) {
  refused.push(await read(get(name)).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how each call ends. */
const ASKS_MUCH = `${OPENS_A_CHILD}
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const panel = await ended(impl.monitoring.panel(handle, { panel: "tables" }, context()));
const statement = JSON.stringify({ query: { collection: "sparse", query_embeddings: [[1]], n_results: 10000, include: ["metadatas"] } });
const query = await ended(impl.console.execute(handle, { statement, page: { unlimited: true } }, context()));
await impl.close(handle, context());
console.log(JSON.stringify({ panel, query }));
`;

/** Prints how a refusal of 15 MiB that each level of escapes doubles the work of is told. */
const QUOTES_LONG = `${OPENS_A_CHILD}
const statement = JSON.stringify({ get: { collection: "refused" } });
const run = impl.console.execute(handle, { statement, page: { limit: 5, offset: 0 } }, context());
const said = await run.then(() => "answered", ({ message }) => message);
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Prints how many records are read with their embeddings, and how many numbers the last one has. */
const READS_EMBEDDINGS = `${OPENS_A_CHILD}
const statement = JSON.stringify({ get: { collection: "embedded", include: ["embeddings"], limit: 250 } });
const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
await result.close();
await impl.close(handle, context());
console.log(JSON.stringify({ rows: rows.length, numbers: rows.at(-1).find(Array.isArray).length }));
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

const TOO_LARGE = "One record here is more than one answer may hold: 32 MiB or 1,000,000 values.";

test(
  "the built bundle under Node.js opens a connection and reads rows and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      ids: ["a", "b/2", "\u00fc \u202e"],
      parts: ["collection", "configuration", "schema", "sampled"],
      refused: [
        expect.stringContaining(TOO_LARGE),
        expect.stringContaining(TOO_LARGE),
        "The answer is not one of Chroma. Check Host and Port.",
      ],
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound cost neither the memory of their sum nor that of the cells their rows would make",
  async () => {
    expect(await printed(ASKS_MUCH, sums)).toEqual({
      panel: "The answers to this call are larger than 32 MiB together, the most one call may take.",
      query:
        "These records and their metadata keys make more than 2,000,000 cells. Leave metadatas out of include, or lower n_results.",
    });
  },
  BOUND_MS,
);

test(
  "a text of the server of 15 MiB is not quoted, and costs neither the memory nor the time to look through it",
  async () => {
    expect(await printed(QUOTES_LONG, wordy)).toBe("(the server's text is longer than 64 KiB and is not shown).");
  },
  BOUND_MS,
);

test(
  "a part of large embeddings is read in little more memory than its numbers take",
  async () => {
    expect(await printed(READS_EMBEDDINGS, many, 64)).toEqual({ rows: 250, numbers: 3_980 });
  },
  BOUND_MS,
);
