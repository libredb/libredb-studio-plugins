/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the answers of a real server, reads rows and a source, is refused answers
 * that would cost it its memory, and reads long texts in time. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { replay, STATEMENTS, VERSIONS } from "../helpers/captured";
import { PASSWORD, USER } from "../helpers/credentials";
import { type Answer, type FakeServer, type Handler, type Recorded } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;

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
const HEAD = '[{"x":';
const BYTES = `${HEAD}{"type":"Buffer","data":[`;
const long = "x".repeat(MIB);

const HOSTILE: Readonly<Record<string, Handler>> = {
  "SELECT 'endless value'": flowing(`${HEAD}"`, long, ENDLESS, '"}]'),
  "SELECT 'endless error'": flowing('{"error":"', long, ENDLESS, '"}'),
  "SELECT 'many rows'": flowing("[", "{},".repeat(MIB / 4), 15, "{}]"),
  "SELECT 'many lists'": flowing("", "[".repeat(MIB), 15, ""),
  "SELECT 'many numbers'": flowing(`${HEAD}[`, "0,".repeat(MIB / 2), 15, "0]}]"),
  "SELECT 'many columns'": {
    body: `[${Array.from({ length: 3_000 }, (_, at) => `{"c${at}":1}`).join()}]`,
  },
  "SELECT 'long words'": { status: 400, body: { error: "\\".repeat(7 * MIB) } },
  "SELECT 'long digits'": flowing(`${HEAD}`, "9".repeat(MIB), 15, "}]"),
  // Bytes of about the size an answer may have.
  "SELECT 'large bytes'": flowing(BYTES, "255,".repeat(500_000), 12, "255]}}]"),
};

/** Long texts, each of one part over and over. */
const LONG_TEXTS = [
  ..."( ) ' \" ` [ ] , . ; - / * a 1 = \\ $ @ \n".split(" "),
  ...[
    "/*",
    "*/",
    "--",
    "''",
    "a ",
    "a,",
    "(a",
    "upper(",
    "SELECT ",
    "ORDER BY ",
    "LIMIT ",
    "USING (",
    "JOIN b ",
    "1+",
    "@{",
  ],
  ...["AND a = 1 ", "'a',", "`a`,", "/* */ ", ";;", "a.", "IN (1) ", "\u00e9", "\t"],
  ...["NOT.", "NOT a.", "IN.", "a.a IN (1) AND ", "a IN ('5', ", "NOT ('5' = ", "a = 1,", "LIKE ("],
];

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "harper-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await replay(VERSIONS.at(-1) ?? "");
  const answers = server.operations.get("sql") as (request: Recorded, response: ServerResponse) => Answer | undefined;
  server.operations.set("sql", (request, response) => {
    const hostile = HOSTILE[request.sql ?? ""];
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
  ...context(), engine: "harper", connectionId: "node-runtime",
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
const { first } = await read(${JSON.stringify(STATEMENTS.dog)});
const source = await impl.objects.source(handle, { path: ["shop", "typed"], kind: "table" }, context());
const { first: [bytes] } = await read("SELECT 'large bytes'");
const refused = {};
for (const statement of ${JSON.stringify(Object.keys(HOSTILE).slice(0, -1))}) {
  refused[statement] = await read(statement).then(() => "answered", ({ message }) => message.slice(0, 200));
}
await impl.close(handle, context());
const parts = source.parts.map(({ id }) => id);
console.log(JSON.stringify({ bun: process.versions.bun ?? null, first: first.length, parts, bytes: bytes.length, refused }));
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
    const TOO_LARGE = "The answer is larger than 32 MiB, the most one request may take. Ask for fewer rows or columns.";
    const TOO_MANY =
      "The answer holds more than 500,000 rows and objects or 2,000,000 values, the most one request may take. Ask for fewer rows or columns.";
    expect(await printed(READS, server)).toEqual({
      bun: null,
      first: 3,
      parts: ["description"],
      bytes: 6_000_001,
      refused: {
        "SELECT 'endless value'": TOO_LARGE,
        "SELECT 'endless error'": TOO_LARGE,
        "SELECT 'many rows'": TOO_MANY,
        "SELECT 'many lists'": expect.stringContaining("more than 64 levels deep"),
        "SELECT 'many numbers'": "answered",
        "SELECT 'many columns'": expect.stringContaining("more than 5,000,000 cells"),
        "SELECT 'long words'": expect.stringContaining("longer than 65,536 characters"),
        "SELECT 'long digits'": "answered",
      },
    });
  },
  BOUND_MS,
);

/**
 * What it prints is each text that is slow: read in more than half a second, and in more than eight times what a quarter
 * of it takes. A slow machine takes longer for both, and a text whose reading grows with its square takes sixteen times.
 * The two are compared only once the text was read a few times: the first readings also pay for what Node.js compiles on
 * the way, which the quarter would no longer pay.
 */
const READS_LONG = `${OPENS_A_CHILD}
// The processor's time, and the least of three or the first that is short enough: a busy machine lengthens neither much.
const read = async (head, part, bytes, enough) => {
  const statement = head + part.repeat(Math.floor(bytes / Buffer.byteLength(part)));
  let took = Infinity;
  for (let turn = 0; turn < 3 && took > enough; turn += 1) {
    const before = process.cpuUsage();
    await impl.console.execute(handle, { statement, page: { unlimited: true } }, context()).catch(() => undefined);
    const { user, system } = process.cpuUsage(before);
    took = Math.min(took, Math.round((user + system) / 1000));
  }
  return took;
};
const slow = [];
for (const part of ${JSON.stringify(LONG_TEXTS)}) {
  for (const head of ["SELECT ", "SELECT * FROM a WHERE ", "INSERT INTO a (b) VALUES (", "UPDATE a.b SET ", "DELETE FROM a.b WHERE "]) {
    if ((await read(head, part, 65536, 500)) <= 500) continue;
    const quarter = await read(head, part, 16384, 0);
    const took = await read(head, part, 65536, 500);
    if (took > 500 && took > 8 * quarter) slow.push([head, part, took]);
  }
}
await impl.close(handle, context());
console.log(JSON.stringify(slow));
`;

test(
  "a long text is read in time and in memory, whatever it is made of",
  async () => {
    server.operations.set("sql", { status: 400, body: { error: "Invalid SQL" } });
    expect(await printed(READS_LONG, server)).toEqual([]);
  },
  BOUND_MS,
);
