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
import {
  endless,
  errorAnswer,
  type FakeServer,
  fakeServer,
  finish,
  type Handler,
  start,
  table,
} from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const HEAD = start(["x string"]);

/** An answer of `pieces` parts behind `start`, written as fast as they are read and never past what is taken. */
const flowing =
  (start: string, piece: string, pieces: number, end: string): Handler =>
  (_, response) => {
    response.writeHead(200, { "x-timeplus-query-id": "q", "x-timeplus-format": "JSONCompact" });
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
/** One of the tree's answers, within the bound of one and past it where a call has three of them. */
const large = table(["name string", "table string"], [["t", "x".repeat(12 * MIB)]]);
const LIVE = "SELECT live";

const HOSTILE: Readonly<Record<string, Handler>> = {
  "SELECT one row": flowing(`${HEAD}["`, long, ENDLESS, `"]${finish(1)}`),
  "SELECT beside the rows": flowing(`${HEAD}["a"]],"x":"`, long, ENDLESS, '"}'),
  "SELECT an error": flowing(`${HEAD}["a"]],"exception":"`, long, ENDLESS, '"}'),
  "SELECT many parts": flowing(`${HEAD}[`, "0,".repeat(MIB / 2), 15, `0]${finish(1)}`),
  "SELECT long words": errorAnswer(400, 36, "\\".repeat(3 * MIB)),
  "SELECT many rows": flowing(HEAD, `["${"r".repeat(1_000)}"],`.repeat(1_000), ENDLESS, `["r"]${finish(400_001)}`),
  [LIVE]: endless(["x string"], { rows: [["a"]] }),
  [`EXPLAIN PIPELINE ${LIVE}`]: table(["explain string"], [["StreamingStoreSource 0 → 1"]]),
};

let scratch = "";
let server: FakeServer;
let sums: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "timeplus-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({ ...capturedAnswers(VERSIONS.at(-1) ?? ""), ...HOSTILE });
  sums = await fakeServer({ "SELECT*": large });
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
const context = (ms = 30000) => ({
  deadline: Date.now() + ms, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "timeplus", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const READS = `${OPENS_A_CHILD}
const read = async (statement, ms) => {
  const answer = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context(ms));
  const { results: [result], warnings } = answer;
  const found = { first: undefined, count: 0, said: warnings.map(({ message }) => message) };
  for (let done = false; !done;) {
    const batch = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
    found.first ??= batch.rows[0];
    found.count += batch.rows.length;
    done = batch.done;
  }
  await result.close();
  return found;
};
const live = await read("SELECT live", 4000);
const source = await impl.objects.source(handle, { path: ["default", "prices"], kind: "stream" }, context());
const many = await read("SELECT many rows");
const refused = {};
for (const statement of ["one row", "beside the rows", "an error", "many parts", "long words"]) {
  refused[statement] = await read("SELECT " + statement).then(() => "answered", ({ message }) => message);
}
await impl.close(handle, context());
const [{ text }] = source.parts;
console.log(JSON.stringify({ bun: process.versions.bun ?? null, live, text, many: many.count, refused }));
`;

/** Prints how one call of many large answers ends. */
const ASKS_MUCH = `${OPENS_A_CHILD}
const source = impl.objects.tree(handle, { action: "describeMany", container: ["default"], kind: "stream" }, context());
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
  "the built bundle under Node.js opens a connection and reads rows, a live read and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
      bun: null,
      live: { first: ["a"], count: 1, said: [expect.stringContaining("This is the 1 row of the first 2 seconds.")] },
      text: expect.stringMatching(/^CREATE STREAM /),
      many: 400_001,
      refused: {
        "one row": "One row is larger than 16 MiB, the most this package reads.",
        "beside the rows":
          "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.",
        "an error": "What stands beside the rows of this answer is larger than 4 MiB, the most this package reads.",
        "many parts": expect.stringContaining("The answer holds more than 2,000,000 values at once"),
        "long words": expect.stringMatching(/^\\{1,2000}\.$/),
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
