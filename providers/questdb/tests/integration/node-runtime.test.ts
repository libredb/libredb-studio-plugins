/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads rows and a source, and is refused answers
 * that would cost it its memory. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { errorAnswer, type FakeServer, fakeServer, type Handler, table } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const HEAD = '{"query":"q","columns":[{"name":"x","type":"VARCHAR"}],"timestamp":-1,"dataset":[';

/** An answer of `pieces` parts behind `start`, written as fast as they are read and never past what is taken. */
const flowing =
  (start: string, piece: string, pieces: number, end: string): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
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
const long = "x".repeat(MIB);
const words = "\\".repeat(7 * MIB);
const large = { body: `{"columns":[{"name":"ddl","type":"STRING"}],"dataset":[["x"]],"x":"${"x".repeat(12 * MIB)}"}` };

const HOSTILE: Readonly<Record<string, Handler>> = {
  "exec one row": flowing(`${HEAD}["`, long, ENDLESS, '"]],"count":1}'),
  "exec beside the rows": flowing(`${HEAD}["a"]],"x":"`, long, ENDLESS, '"}'),
  "exec an error": flowing('{"error":"', long, ENDLESS, '"}'),
  "exec many parts": flowing(`${HEAD}[`, "0,".repeat(MIB / 2), 15, "0]]}"),
  "exec long words": errorAnswer(400, words),
  "exec many rows": flowing(HEAD, `["${"r".repeat(1_000)}"],`.repeat(1_000), ENDLESS, '["r"]],"count":400001}'),
};

let scratch = "";
let server: FakeServer;
let sums: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "questdb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({ ...capturedAnswers(VERSIONS.at(-1) ?? ""), ...HOSTILE });
  sums = await fakeServer({
    "exec SELECT 1": table(["1 INT"], [[1]]),
    exec: large,
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  await sums.close();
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
  ...context(), engine: "questdb", connectionId: "node-runtime",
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
const { first } = await read("select * from types");
const source = await impl.objects.source(handle, { path: ["trades"], kind: "table" }, context());
const many = await read("many rows");
const refused = {};
for (const statement of ["one row", "beside the rows", "an error", "many parts", "long words"]) {
  refused[statement] = await read(statement).then(() => "answered", ({ message }) => message);
}
await impl.close(handle, context());
const parts = source.parts.map(({ id }) => id);
console.log(JSON.stringify({ bun: process.versions.bun ?? null, first, parts, many: many.count, refused }));
`;

/** Prints how one call of many large answers ends. */
const ASKS_MUCH = `${OPENS_A_CHILD}
const source = impl.objects.source(handle, { path: ["t"], kind: "table" }, context());
const ended = await source.then(() => "answered", ({ message }) => message);
await impl.close(handle, context());
console.log(JSON.stringify(ended));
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
    expect(await printed(READS, server)).toEqual({
      bun: null,
      first: expect.arrayContaining(["9007199254740993"]),
      parts: ["definition", "state", "partitions"],
      many: 400_001,
      refused: {
        "one row": "One row is larger than 16 MiB, the most this package reads.",
        "beside the rows":
          "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.",
        "an error": "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.",
        "many parts": "The answer holds more than 2,000,000 values at once, the most this package reads.",
        "long words": expect.stringContaining("(the server's text is longer than 64 KiB and is not shown)"),
      },
    });
  },
  BOUND_MS,
);

test(
  "answers within their own bound cost not the memory of their sum",
  async () => {
    expect(await printed(ASKS_MUCH, sums)).toBe(
      "The answers to this call are larger than 32 MiB together, the most one call may take.",
    );
  },
  BOUND_MS,
);
