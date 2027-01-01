/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child loads the bundle, opens its record on a server, reads pages and is refused answers that would cost it its
 * memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { SPARQL_JSON } from "../helpers/answers";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeEndpoint, fakeEndpoint, type Handler, json } from "../helpers/fake-endpoint";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const ROWS = 300_000;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;
const HEAD = '{"head":{"vars":["n"]},"results":{"bindings":[';
const row = (at: number): string =>
  `{"n":{"type":"literal","value":"${at}","datatype":"http://www.w3.org/2001/XMLSchema#integer"}}`;

/** Writes `front` and then `piece` after piece, until the client goes away or the end that `count` says. */
const written =
  (front: string, piece: (at: number) => string, count: number, end = ""): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": SPARQL_JSON });
    response.write(front);
    let at = 0;
    const more = (): void => {
      for (; at < count && !response.destroyed;) {
        at += 1;
        if (!response.write(piece(at - 1))) return void response.once("drain", more);
      }
      response.end(end);
    };
    more();
    return undefined;
  };

const BLOCK = 1_000;
const block = (at: number): string =>
  Array.from({ length: BLOCK }, (_, each) => `${at + each === 0 ? "" : ","}${row(at * BLOCK + each)}`).join("");
const x = "x".repeat(MIB);

/** What answers a query, by the word of its comment. */
const ANSWERS: Readonly<Record<string, Handler>> = {
  many: written(HEAD, block, ROWS / BLOCK, "]}}"),
  row: written(`${HEAD}{"n":{"type":"literal","value":"`, () => x, ENDLESS_MIB),
  beside: written('{"x":"', () => x, ENDLESS_MIB),
  words: written(`${HEAD}${row(1)}, Stopped here `, () => x, ENDLESS_MIB),
  deep: json(`${HEAD}{"n":${'{"a":'.repeat(2 * MIB)}`),
  empty: json(`${HEAD}${"{},".repeat(4 * MIB)}{}]}}`),
};

let scratch = "";
let endpoint: FakeEndpoint;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "sparql-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  endpoint = await fakeEndpoint(
    (request, response) => {
      const handler = ANSWERS[/# (\w+)$/.exec(request.query)?.[1] ?? ""] ?? json('{"boolean":true}');
      return typeof handler === "function" ? handler(request, response) : handler;
    },
    { signIn: true },
  );
}, BOUND_MS);

afterAll(async () => {
  await endpoint.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service, and reads. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "sparql", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), apiPath: "/sparql", user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (word, offset, limit) => {
  const statement = "SELECT ?n { ?s ?p ?n } # " + word;
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit, offset } }, context());
  const rows = [];
  try {
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
      rows.push(...batch.rows.map(([cell]) => cell));
      done = batch.done;
    }
  } finally {
    await result.close();
  }
  return rows;
};
const { description } = await impl.health(handle, context());
const last = await read("many", ${ROWS - 2}, 501);
const empty = (await read("empty", 4000000, 3)).length;
const refused = [];
for (const word of ["row", "beside", "words", "deep"]) {
  refused.push(await read(word, 0, 501).then(() => "answered", ({ message }) => message.slice(0, 120)));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, description, last, empty, refused }));
`;

test(
  "the built bundle under Node.js reads the last page of a large answer, and refuses hostile ones, in 256 MB",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(endpoint.port), USER, PASSWORD], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      description: "SPARQL endpoint",
      last: [ROWS - 2, ROWS - 1],
      empty: 3,
      refused: [
        "One row is larger than 16 MiB, the most this provider reads.",
        "What stands beside the rows of this answer is larger than 1 MiB, the most this provider reads.",
        "One row is larger than 16 MiB, the most this provider reads.",
        "The server broke off its answer before its end. Narrow the query, or give it more time.",
      ],
    });
  },
  BOUND_MS,
);
