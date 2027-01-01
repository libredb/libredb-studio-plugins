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
import { errorAnswer, type FakeServer, fakeServer, type Handler, OPENS, searchesOf } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
const SEARCHES = "POST /multi_search";
const HOSTILE = ["parts", "deep", "endless"];
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the collection a search names. */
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

/** Aliases of collections whose schemas are 12 MiB each, so the descriptions of all are more than one call may take. */
const LARGE_ONES = Array.from({ length: 8 }, (_, at) => `large${at}`);
const LARGE: Readonly<Record<string, Handler>> = {
  ...OPENS,
  "GET /aliases": { body: { aliases: LARGE_ONES.map((name) => ({ name, collection_name: name })) } },
  ...Object.fromEntries(
    LARGE_ONES.map((name): [string, Handler] => [
      `GET /collections/${name}`,
      { body: `{"fields":[],"x":"${"x".repeat(12 * MIB)}"}` },
    ]),
  ),
};

/** A document of just under the most values an answer may hold, each an object of one member. */
const listOf = (item: string): string => `[${`${item},`.repeat(489_999)}${item}]`;

let scratch = "";
let server: FakeServer;
let many: FakeServer;
let sums: FakeServer;
let wordy: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "typesense-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const captured = capturedAnswers(VERSIONS.at(-1) ?? "30.2");
  const others = Object.fromEntries(HOSTILE.map((name) => [name, hostile(name)]));
  server = await fakeServer({
    ...captured,
    [SEARCHES]: searchesOf({ types: captured[SEARCHES] as Handler, ...others }),
  });
  sums = await fakeServer(LARGE);
  const words = "\\".repeat(15 * MIB);
  wordy = await fakeServer({
    ...OPENS,
    [SEARCHES]: searchesOf({
      refused: errorAnswer(500, words),
      // Each of its characters is an escape, which the search for the key has to read through.
      escaped: { body: `{"results":[{"found":1,"hits":[{"document":{"id":"1","t":${JSON.stringify(words)}}}]}]}` },
    }),
  });
  const holding = (item: string): Handler => ({
    body: `{"results":[{"found":1,"hits":[{"document":{"id":"1","list":${listOf(item)}}}]}]}`,
  });
  many = await fakeServer({
    ...OPENS,
    [SEARCHES]: searchesOf({ small: holding('{"a":1}'), numbered: holding('{"34":1}') }),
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
  ...context(), engine: "typesense", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

/** Reads \`collection\`, and answers the rows of its page. */
const READ = `
const read = async (collection, more = {}) => {
  const statement = JSON.stringify({ search: { collection, q: "*", ...more } });
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
  await result.close();
  return rows;
};
const refusal = (work) => work.then(() => "answered", ({ message }) => message);
`;

const READS = `${OPENS_A_CHILD}${READ}
const ids = (await read("types", { limit: 500 })).map(([id]) => id);
const source = await impl.objects.source(handle, { path: ["orders"], kind: "collection" }, context());
const refused = [];
for (const name of ["parts", "endless", "deep"]) refused.push(await refusal(read(name, { limit: 1 })));
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how the description of every alias ends. */
const ASKS_MUCH = `${OPENS_A_CHILD}${READ}
const all = { action: "describeMany", container: [], kind: "alias" };
const described = await refusal(impl.objects.tree(handle, all, context()));
await impl.close(handle, context());
console.log(JSON.stringify(described));
`;

/** Prints how a refusal of 15 MiB is told, and how many characters a document of as many escapes was read with. */
const QUOTES_LONG = `${OPENS_A_CHILD}${READ}
const said = await refusal(read("refused", { limit: 5 }));
const [[, text]] = await read("escaped", { limit: 1 });
await impl.close(handle, context());
console.log(JSON.stringify([said, text.length]));
`;

/** Prints how many small values a document was read with, whose list is shown as its text for their number, and how one of as many that take ten times as much ends. */
const READS_MANY = `${OPENS_A_CHILD}${READ}
const items = JSON.parse((await read("small", { limit: 1 }))[0][1]).length;
const numbered = await refusal(read("numbered", { limit: 1 }));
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

const TOO_LARGE = "The documents here are larger than one answer may hold, 32 MiB or 1,000,000 values.";

test(
  "the built bundle under Node.js opens a connection and reads rows and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      ids: ["2", "1"],
      parts: ["schema"],
      refused: HOSTILE.map(() => expect.stringContaining(TOO_LARGE)),
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound do not cost the memory of their sum",
  async () => {
    expect(await printed(ASKS_MUCH, sums)).toBe(
      "The answers to this call are larger than 64 MiB together, the most one call may take.",
    );
  },
  BOUND_MS,
);

test(
  "a text of 15 MiB is not quoted, and one of as many escapes is read in the same memory and a moment",
  async () => {
    expect(await printed(QUOTES_LONG, wordy, 512)).toEqual([
      "(the server's text was left out because it is longer than 65,536 characters).",
      15 * MIB,
    ]);
  },
  BOUND_MS,
);

test(
  "a document of very many small values is read in little more memory than they take, and one of too many is refused",
  async () => {
    expect(await printed(READS_MANY, many, 128)).toEqual({
      items: 490_000,
      numbered: expect.stringContaining(TOO_LARGE),
    });
  },
  BOUND_MS,
);
