/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads a table and a source, and is refused
 * answers that would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers } from "../helpers/captures";
import { ACCESS_KEY_ID, SECRET_ACCESS_KEY } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the table a request names. */
const hostile: Handler = ({ body }, response) => {
  if (body.TableName === "parts") return { body: `{"Item":[${"0,".repeat(7 * MIB)}0]}` };
  if (body.TableName === "deep") return { body: `{"Item":${"[".repeat(7 * MIB)}` };
  response.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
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

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dynamodb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({ ...capturedAnswers("local"), GetItem: hostile });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** What the child runs: the calls the host makes after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "dynamodb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  const at = result.columns.findIndex(({ name }) => name === "id");
  return rows.map((row) => row[at]);
};
const ids = await read(JSON.stringify({ Scan: { TableName: "types" } }));
const source = await impl.objects.source(handle, { path: ["shop.Orders-2026"], kind: "table" }, context());
const refused = [];
for (const TableName of ["parts", "deep", "endless"]) {
  const statement = JSON.stringify({ GetItem: { TableName, Key: { id: { S: "a" } } } });
  refused.push(await read(statement).then(() => "answered", ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, ids: ids.sort(), parts: source.parts.map(({ id }) => id), refused }));
`;

test(
  "the built bundle under Node.js opens a connection and reads a table and a source, and refuses hostile answers",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const program = path.join(scratch, "program.mjs");
    writeFileSync(program, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn(
      [node, "--max-old-space-size=256", program, entry, String(server.port), ACCESS_KEY_ID, SECRET_ACCESS_KEY],
      {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      ids: ["all", "sparse"],
      parts: ["table", "time-to-live", "sampled"],
      refused: [
        "The answer holds more than 3,000,000 values, the most one request may take. Ask for fewer items with Limit, or for fewer attributes.",
        "The answer nests deeper than 200 levels, which no answer of the DynamoDB API does.",
        "The answer is larger than 16 MiB, the most one request may take. Ask for fewer items with Limit, or for fewer attributes.",
      ],
    });
  },
  BOUND_MS,
);
