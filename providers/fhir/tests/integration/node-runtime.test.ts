/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record, reads records and a source, and is refused answers that would cost it its
 * memory. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { searchset } from "../helpers/bundles";
import { PASSWORD } from "../helpers/credentials";
import { statement } from "../helpers/descriptions";
import { type FakeServer, fakeServer, type Handler, outcome } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

const ENTRIES = '{"resourceType":"Bundle","type":"searchset","entry":';
/** A search that found one record of `kind`, which holds `member` beside its id. */
const holding = (kind: string, member: string): Handler => ({
  body: `${ENTRIES}[{"resource":{"resourceType":"${kind}","id":"1",${member}},"search":{"mode":"match"}}]}`,
});

const endless: Handler = (_, response) => {
  response.writeHead(200, { "content-type": "application/fhir+json" });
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

const WORDS = "\\".repeat(15 * MIB);
/** A list of just under the most values an answer may hold, each an object of one member. */
const MANY = `"list":[${'{"a":1},'.repeat(489_999)}{"a":1}]`;

/** What a search of each of these kinds is answered. */
const KINDS: Readonly<Record<string, Handler>> = {
  Organization: { body: searchset({ kind: "Organization", ids: [1, 2], total: 2 }) },
  Parts: { body: `${ENTRIES}[${"[],".repeat(5 * MIB)}[]]}` },
  // Deeper than a parse that calls itself for each level can go.
  Deep: { body: `${ENTRIES}${"[".repeat(DEEP)}${"]".repeat(DEEP)}}` },
  Endless: endless,
  Refused: outcome(500, WORDS),
  // Each of its characters is an escape, which the search for the credential has to read through.
  Escaped: holding("Escaped", `"language":${JSON.stringify(WORDS)}`),
  Many: holding("Many", MANY),
  Short: outcome(500, "not today"),
};

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "fhir-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const kinds = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, {}]));
  server = await fakeServer({
    "GET /fhir/metadata": { body: statement({ kinds }) },
    ...Object.fromEntries(Object.entries(KINDS).map(([kind, answer]) => [`POST /fhir/${kind}/_search`, answer])),
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record, as the host does after admission, and reads a page of it. */
const OPENS_A_CHILD = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
// What is left of a call is no whole number of milliseconds, and a timer of Node.js takes whole ones alone.
const context = () => ({
  deadline: Date.now() + 30000.5, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "fhir", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), apiPath: "/fhir", authMethod: "basic", user: "reader", password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (kind, limit) => {
  const statement = "GET " + kind + "?_count=" + limit;
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
  await result.close();
  return rows;
};
const refusal = (work) => work.then(() => "answered", ({ message }) => message);
`;

const ENDS = `
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Runs `program` in a Node.js child, and answers what it printed. */
async function printed(program: string, space = 256): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, `${OPENS_A_CHILD}${program}${ENDS}`);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, `--max-old-space-size=${space}`, file, entry, String(server.port), PASSWORD], {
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
    const reads = `
const ids = (await read("Organization", 5)).map((row) => row[1]);
const source = await impl.objects.source(handle, { path: ["Organization"], kind: "resource" }, context());
const refused = [];
for (const kind of ["Parts", "Endless", "Deep"]) refused.push(await refusal(read(kind, 1)));
const said = { bun: process.versions.bun ?? null, ids, parts: source.parts.length, refused };`;
    expect(await printed(reads)).toEqual({
      bun: null,
      ids: ["1", "2"],
      parts: 1,
      refused: [
        expect.stringContaining("larger than one answer may hold, 32 MiB or 1,000,000 values."),
        expect.stringContaining("larger than one answer may hold, 32 MiB or 1,000,000 values."),
        "The answer nests deeper than 200 levels, the most one request may take.",
      ],
    });
  },
  BOUND_MS,
);

test(
  "a text of 15 MiB is not quoted, and one of as many escapes is read in the same memory and a moment",
  async () => {
    const quotes = `
const refused = await refusal(read("Refused", 5));
const [row] = await read("Escaped", 1);
const said = [refused, row.at(-1).length];`;
    expect(await printed(quotes, 512)).toEqual([
      expect.stringContaining("left out because it is longer than"),
      15 * MIB,
    ]);
  },
  BOUND_MS,
);

test(
  "a refusal of a search for thousands of numbers repeats none of them",
  async () => {
    const list = `
const numbers = Array.from({ length: 5000 }, (_, at) => 19610000000 + at).join(",");
const statement = "GET Short?identifier=" + numbers;
const said = await refusal(impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context()));`;
    expect(await printed(list)).toBe("The server answered 500: not today.");
  },
  BOUND_MS,
);

test(
  "a record of very many small values is read in little more memory than they take",
  async () => {
    const many = `
const [row] = await read("Many", 1);
const cell = row.at(-1);
const said = (typeof cell === "string" ? JSON.parse(cell) : cell).length;`;
    expect(await printed(many, 256)).toBe(490_000);
  },
  BOUND_MS,
);
