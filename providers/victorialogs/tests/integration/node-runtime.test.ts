/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child loads the bundle, opens its record on the captured answers, reads lines and a source, and is refused answers
 * that would cost it its memory. Another child asks a server whose answer is within its bound for what only work on
 * each pair of its members would cost. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { CAPTURES, capturedAnswers } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler, list } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const VERSION = "1.57.0";
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

const NDJSON = { "content-type": "application/stream+json" };

/** Answers that end the read before they are parsed or whole, by the last word of a query. */
const hostile: Handler = ({ params }, response) => {
  const { query = "" } = params;
  if (query.includes("# parts")) return { headers: NDJSON, body: `{"a":[${"0,".repeat(7 * MIB)}0]}\n` };
  if (query.includes("# deep")) return { headers: NDJSON, body: `{"a":${"[".repeat(7 * MIB)}` };
  if (query.includes("# wordy"))
    return { status: 400, headers: { "content-type": "text/plain" }, body: "\\".repeat(30 * MIB) };
  response.writeHead(200, NDJSON);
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

const NAMES = 200_000;
const values = Array.from({ length: NAMES }, (_, at) => ({ value: `k${at}`, hits: 1 }));

let scratch = "";
let server: FakeServer;
let large: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "victorialogs-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const captured = capturedAnswers(VERSION);
  const replay = captured.query as Extract<Handler, (...args: never[]) => unknown>;
  server = await fakeServer({
    ...captured,
    query: (request, response) =>
      request.params.query?.includes("shop") === true ? replay(request, response) : hostile(request, response),
  });
  large = await fakeServer({ ...captured, lineFields: { body: { values } } });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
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
  ...context(), engine: "victorialogs", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const now = BigInt(CAPTURES[VERSION].now) / BigInt(1_000_000);
const iso = (ms: bigint): string => new Date(Number(ms)).toISOString();

const READS = `${OPENS}
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  const at = result.columns.findIndex(({ name }) => name === "line");
  return rows.map((row) => row[at]);
};
const messages = await read(${JSON.stringify(`# from=${iso(now - BigInt(3_600_000))} to=${iso(now + BigInt(1_000))} limit=2\n{app="shop"}`)});
const source = await impl.objects.source(handle, { path: ["app", "burst"], kind: "value" }, context()).catch(({ message }) => message);
const refused = [];
for (const word of ["parts", "deep", "endless", "wordy"]) {
  refused.push(await read('# since=1h\\n{app="a"} # ' + word).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, messages, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how long a description of very many names took. */
const ASKS_MUCH = `${OPENS}
const started = performance.now();
const { detail } = await impl.objects.tree(handle, { action: "describe", path: ["app", "a"], kind: "value" }, context());
const ms = performance.now() - started;
await impl.close(handle, context());
console.log(JSON.stringify({ columns: detail.columns.length, ms }));
`;

/** Runs `program` in a Node.js child against `of`, and answers what it printed. */
async function printed(program: string, of: FakeServer): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(of.port), USER, PASSWORD], {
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
  "the built bundle under Node.js opens a connection and reads lines and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      messages: ["order 2999", "order 2998"],
      parts: ["streams", "fields"],
      refused: [
        "The answer holds more than 1,000,000 values, the most one request may take. Read fewer lines with limit, or a shorter range.",
        "The answer nests deeper than 32 levels, which no answer of VictoriaLogs does.",
        "The answer is larger than 32 MiB, the most one request may take. Read fewer lines with limit, or a shorter range.",
        "(the server's text was left out because it is longer than 65,536 characters)",
      ],
    });
  },
  BOUND_MS,
);

test(
  "an answer within its bound costs not the time of its square",
  async () => {
    const asked = (await printed(ASKS_MUCH, large)) as { readonly ms: number };
    expect(asked).toMatchObject({ columns: 1_000 });
    expect(asked.ms).toBeLessThan(10_000);
  },
  BOUND_MS,
);
