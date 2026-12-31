/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the answers of a real node, reads rows and a source, and is refused answers
 * that would cost it its memory. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { replay, STATEMENTS, VERSIONS } from "../helpers/captured";
import { PASSWORD, USER } from "../helpers/credentials";
import { type Answer, type FakeServer, type Handler, type Recorded, VERSION } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;

/** An answer of `pieces` parts behind `start`, written as fast as they are read and never past what is taken. */
const flowing =
  (start: string, piece: string, pieces: number, end: string): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": "application/json", ...VERSION });
    response.write(start);
    let sent = 0;
    const more = (): void => {
      while (sent < pieces && !response.destroyed) {
        sent += 1;
        if (!response.write(piece)) return void response.once("drain", more);
      }
      response.end(end);
    };
    more();
    return undefined;
  };

/** Longer than a child may hold, so one that read on would fail here and not fill the machine. */
const ENDLESS = 400;
const HEAD = '{"results":[{"columns":["x"],"types":["blob"],"values":[';
const long = "x".repeat(MIB);

const HOSTILE: Readonly<Record<string, Handler>> = {
  "SELECT 'endless value'": flowing(`${HEAD}["`, long, ENDLESS, '"]]}]}'),
  "SELECT 'endless error'": flowing('{"results":[{"error":"', long, ENDLESS, '"}]}'),
  "SELECT 'many rows'": flowing(HEAD, "[1],".repeat(MIB / 4), 15, "[1]]}]}"),
  "SELECT 'many lists'": flowing("", "[".repeat(MIB), 15, ""),
  "SELECT 'many numbers'": flowing(`${HEAD}[`, "0,".repeat(MIB / 2), 15, "0]]}]}"),
  "SELECT 'long words'": { body: { results: [{ error: "\\".repeat(7 * MIB) }] } },
  "SELECT 'long digits'": flowing(`${HEAD}[`, "9".repeat(MIB), 15, "]]}]}"),
  "SELECT 'blob too large'": flowing(`${HEAD}[[`, "0,".repeat(MIB / 2), 15, "0]]]}]}"),
  // A blob of the size an answer may have.
  "SELECT 'large blob'": flowing(`${HEAD}[[`, "255,".repeat(500_000), 3, "255]]]}]}"),
};

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "rqlite-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await replay(VERSIONS.at(-1) ?? "");
  const answers = server.routes.get("/db/query") as (request: Recorded, response: ServerResponse) => Answer | undefined;
  server.routes.set("/db/query", (request, response) => {
    const hostile = HOSTILE[request.statements[0] ?? ""];
    return typeof hostile === "function" ? hostile(request, response) : (hostile ?? answers(request, response));
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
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
  ...context(), engine: "rqlite", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const READS = `${OPENS_A_CHILD}
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  const found = { first: undefined, count: 0 };
  for (let done = false; !done;) {
    const batch = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
    found.first ??= batch.rows[0];
    found.count += batch.rows.length;
    done = batch.done;
  }
  await result.close();
  return found;
};
const { first } = await read(${JSON.stringify(STATEMENTS.city)});
const source = await impl.objects.source(handle, { path: ["city"], kind: "table" }, context());
const { first: [blob] } = await read("SELECT 'large blob'");
const refused = {};
for (const statement of ${JSON.stringify(Object.keys(HOSTILE).slice(0, -1))}) {
  refused[statement] = await read(statement).then(() => "answered", ({ message }) => message.slice(0, 200));
}
await impl.close(handle, context());
const parts = source.parts.map(({ id }) => id);
console.log(JSON.stringify({ bun: process.versions.bun ?? null, first: first.slice(0, 3), parts, blob: blob.length, refused }));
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
  "the built bundle under Node.js opens a connection and reads rows and a source, and refuses hostile answers",
  async () => {
    const TOO_LARGE = "The answer is larger than 16 MiB, the most one request may take. Ask for fewer rows or columns.";
    const TOO_MANY =
      "The answer holds more than 500,000 rows or 2,000,000 values, each byte of a blob one of them, the most one request may take. Ask for fewer rows or columns.";
    expect(await printed(READS, server)).toEqual({
      bun: null,
      first: [1, "NL", "Amsterdam"],
      parts: ["definition"],
      blob: 1_500_001,
      refused: {
        "SELECT 'endless value'": TOO_LARGE,
        "SELECT 'endless error'": TOO_LARGE,
        "SELECT 'many rows'": TOO_MANY,
        "SELECT 'many lists'": "The answer is not one of rqlite. Check Host and Port.",
        "SELECT 'many numbers'": TOO_MANY,
        "SELECT 'blob too large'": TOO_MANY,
        "SELECT 'long words'": expect.stringContaining("longer than 65,536 characters"),
        "SELECT 'long digits'": "answered",
      },
    });
  },
  BOUND_MS,
);
