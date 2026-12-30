/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the double, reads rows, and is refused answers and texts that would
 * cost it its memory or its time. The child is bounded in both.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { guarded } from "../../src/ask";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const START = '{"status":{"errors":[],"summary":""},"console":[],"result":';
const HEAD = `${START}[{"columns":[{"name":"x","type":"VARCHAR(9)"}],"content":[`;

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

const long = "x".repeat(MIB);
/** Longer than the child may hold, so one that read on would fail here and not fill the machine. */
const HOSTILE: Readonly<Record<string, Handler>> = {
  "SELECT 'one cell'": flowing(`${HEAD}["`, long, 400, '"]]}]}'),
  "SELECT 'an error'": flowing('{"status":{"errors":[{"error":"', long, 400, '"}]}}'),
  "SELECT 'many rows'": flowing(HEAD, "[0],".repeat(MIB / 4), 24, "[0]]}]}"),
  "SELECT 'many values'": flowing(`${HEAD}[`, "0,".repeat(MIB / 2), 24, "0]]}]}"),
  "SELECT 'deep'": flowing(`${HEAD}[`, "[".repeat(MIB), 8, "]]}]}"),
  "SELECT 'long words'": {
    body: { status: { errors: [{ error: "\\".repeat(6 * MIB), code: 1 }] }, result: {} },
  },
};

/** What the package asks for the text of a view. */
const VIEW_TEXT = `SELECT ${guarded("VIEW_DEFINITION")} AS d FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`;

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "iris-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({
    ...HOSTILE,
    // A view whose list of columns holds many quotes and never ends, and one with half a megabyte of spaces.
    [VIEW_TEXT]: ({ parameters = [] }) => ({
      columns: ["d VARCHAR(1048576)"],
      rows: [[`\u0002${parameters[1] === "Quotes" ? `(${'""'.repeat(60)}` : `SELECT 1${" ".repeat(MIB / 2)}x`}`]],
    }),
    "SELECT n FROM t": {
      columns: ["n BIGINT", "t VARCHAR(9)"],
      rows: [
        ["9007199254740993", ""],
        [null, null],
      ],
    },
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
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
  ...context(), engine: "iris", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: true, managed: false, literalSeedFile: false },
});
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
  await result.close();
  return rows;
};
const ended = (statement) => read(statement).then(() => "answered", ({ message }) => message);
const rows = await read("SELECT n FROM t");
const refused = {};
for (const name of ["one cell", "an error", "many rows", "many values", "deep", "long words"]) refused[name] = await ended("SELECT '" + name + "'");
const started = performance.now();
const texts = ["(".repeat(400000), "SELECT " + "f(".repeat(200000), "SELECT " + "'a'".repeat(300000), "SELECT " + "a,".repeat(400000) + "a", "/*".repeat(400000), "WITH " + "a AS (SELECT 1), ".repeat(50000) + "SELECT 1 ORDER BY 1", "CREATE PROCEDURE p()" + " ".repeat(900000) + "x"];
for (const text of texts) await ended(text);
for (const name of ["Quotes", "Spaces"]) await impl.objects.source(handle, { path: ["Shop", name], kind: "view" }, context());
const seconds = (performance.now() - started) / 1000;
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, rows, refused, quick: seconds < 20 }));
`;

test(
  "the built bundle under Node.js reads rows, and is refused hostile answers and texts within its bounds",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(server.port), USER, PASSWORD], {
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
    const tooLarge = expect.stringContaining("larger than 32 MiB");
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      rows: [
        ["9007199254740993", ""],
        [null, null],
      ],
      refused: {
        "one cell": tooLarge,
        "an error": tooLarge,
        "many rows": expect.stringContaining("rows"),
        "many values": expect.stringContaining("values"),
        deep: expect.stringContaining("not one of the source code API"),
        "long words": "(the server's text is longer than 64 KiB and is not shown).",
      },
      quick: true,
    });
  },
  BOUND_MS,
);
