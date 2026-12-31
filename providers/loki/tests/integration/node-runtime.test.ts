/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads lines and a source, and is refused answers
 * that would cost it its memory. Another child asks a server whose every answer is within its own bound for what only
 * their sum, or work on each pair of their members, would cost. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { CAPTURES, capturedAnswers } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler, ok } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const VERSION = "3.7.11";
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the last word of a query. */
const hostile: Handler = ({ params }, response) => {
  const { query = "" } = params;
  if (query.endsWith("parts")) return { body: `{"status":"success","data":[${"0,".repeat(7 * MIB)}0]}` };
  if (query.endsWith("deep")) return { body: `{"status":"success","data":${"[".repeat(7 * MIB)}` };
  if (query.endsWith("wordy"))
    return { status: 400, headers: { "content-type": "text/plain" }, body: "\\".repeat(30 * MIB) };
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

/** A text nobody asked for: it brings a call to the bound of its sum, and costs no time to parse. */
const padding = "x".repeat(25 * MIB);
const NAMES = 150_000;
const names = Array.from({ length: NAMES }, (_, at) => `k${at}`);
const LARGE: Readonly<Record<string, Handler>> = {
  ...capturedAnswers(VERSION),
  labels: ({ params }) =>
    params.query === undefined ? { body: { status: "success", data: ["app"], padding } } : ok(names),
  detectedLabels: { body: { detectedLabels: [], padding } },
  limits: { body: { limits: {}, padding } },
  detectedFields: {
    body: {
      fields: names.flatMap((label) => [
        { label, type: "int" },
        { label: `${label}f`, type: "int" },
      ]),
    },
  },
};

let scratch = "";
let server: FakeServer;
let large: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "loki-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const captured = capturedAnswers(VERSION);
  const replay = captured.queryRange as Extract<Handler, (...args: never[]) => unknown>;
  server = await fakeServer({
    ...captured,
    queryRange: (request, response) =>
      request.params.query?.includes("shop") === true ? replay(request, response) : hostile(request, response),
  });
  large = await fakeServer(LARGE);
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
  ...context(), engine: "loki", connectionId: "node-runtime",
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
  const at = result.columns.findIndex(({ name }) => name === "msg");
  return rows.map((row) => row[at]);
};
const messages = await read(${JSON.stringify(`# from=${iso(now - BigInt(3_600_000))} to=${iso(now + BigInt(1_000))} limit=2\n{app="shop"} | json`)});
const source = await impl.objects.source(handle, { path: ["app", "burst"], kind: "value" }, context()).catch(({ message }) => message);
const refused = [];
for (const word of ["parts", "deep", "endless", "wordy"]) {
  refused.push(await read('# since=1h\\n{app="a"} # ' + word).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, messages, parts: source.parts.map(({ id }) => id), refused }));
`;

/** Prints how a call over the bound of its sum ends, and how long a description of very many names took. */
const ASKS_MUCH = `${OPENS}
const panel = await impl.monitoring.panel(handle, { panel: "overview" }, context()).then(() => "answered", ({ message }) => message);
const started = performance.now();
const { detail } = await impl.objects.tree(handle, { action: "describe", path: ["app", "a"], kind: "value" }, context());
const ms = performance.now() - started;
await impl.close(handle, context());
console.log(JSON.stringify({ panel, columns: detail.columns.length, ms }));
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
        "The answer nests deeper than 32 levels, which no answer of Loki does.",
        "The answer is larger than 32 MiB, the most one request may take. Read fewer lines with limit, or a shorter range.",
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
    expect(asked).toMatchObject({
      panel: "The answers to this call are larger than 64 MiB together, the most one call may take.",
      columns: 2 + 2 * NAMES,
    });
    expect(asked.ms).toBeLessThan(10_000);
  },
  BOUND_MS,
);
