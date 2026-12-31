/**
 * A large answer read by the built bundle under Node, in a child whose old space is far smaller than what the answer's
 * samples would take as objects: nothing of it may stand in memory but what its result shows, and what the notices say
 * of the rest has to be right all the same.
 *
 * The child is the test, not a precaution alone: a value that a function keeps while it waits for the next part is seen
 * under Node only, and an answer held whole ends the child there instead of this process.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { howItFailed } from "../helpers/spawn-outcome";

const BOUND_MS = 120_000;
/** Enough for the bundle and for a full page, and far too little for a million samples as objects. */
const OLD_SPACE_MIB = 96;
/** The time of the first sample: 2026-09-23T10:00:00Z in float seconds. */
const AT = 1_790_157_600;

/** The text of `count` samples 15 s apart from `from` on, about 20 bytes each, so 1,560,000 of them are under 32 MiB. */
function samples(count: number, from: number): string {
  return Array.from({ length: count }, (_, at) => `[${from + at * 15},"${(at % 1000) / 10}"]`).join(",");
}

/** The answers by their expression, each as the pieces it is written in. */
const ANSWERS: readonly { readonly query: string; readonly pieces: () => string[] }[] = [
  // 500 series over the same 3,120 instants, and 500 whose instants no other has.
  { query: "shared[13h]", pieces: () => matrix(500, () => samples(3120, AT)) },
  { query: "offset[13h]", pieces: () => matrix(500, (series) => samples(3120, AT + series * 100_000)) },
  // One series, first with labels in Latin-1 and then with one letter outside of it, which makes its text twice as large.
  { query: "one[1000000]", pieces: () => matrix(1, () => samples(1_000_000, AT)) },
  { query: "one\u0131[1000000]", pieces: () => matrix(1, () => samples(1_000_000, AT), "\u0131") },
];

function matrix(series: number, values: (series: number) => string, letter = ""): string[] {
  return [
    '{"status":"success","data":{"resultType":"matrix","result":[',
    ...Array.from(
      { length: series },
      (_, at) =>
        `${at === 0 ? "" : ","}{"metric":{"__name__":"load","host":"server-${letter}${at}"},"values":[${values(at)}]}`,
    ),
    "]}}",
  ];
}

let scratch = "";
let server: Server | undefined;
let port = 0;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "prometheus-large-answer-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      const expression = new URLSearchParams(Buffer.concat(chunks).toString("utf8")).get("query");
      if (expression === null) {
        response.end('{"status":"success","data":{"version":"3.13.3"}}');
        return;
      }
      const answer = ANSWERS.find(({ query }) => query === expression);
      for (const piece of answer?.pieces() ?? []) response.write(piece);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}, BOUND_MS);

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server?.closeAllConnections();
    server?.close(() => resolve());
  });
  rmSync(scratch, { recursive: true, force: true });
});

/** The program the child runs: one query through the record's own implementation, and what it answered as one line. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, statement] = process.argv;
const { default: record } = await import(pathToFileURL(entry).href);
const env = { get: () => undefined };
const socketEgress = { lookup: () => lookup };
const context = () => ({ deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env, socketEgress });
const policy = { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false };
const { handle } = await record.impl.open({
  ...context(), engine: "prometheus", connectionId: "large", connection: { host: "127.0.0.1", port: Number(port) },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] }, policy,
});
const answer = await record.impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
const [result] = answer.results;
await record.impl.close(handle, context());
process.stdout.write(JSON.stringify({ columns: result.columns.length, warnings: answer.warnings.map((warning) => warning.message) }) + "\\n");
`;

/** What the child answered for `statement`, or how it ended. */
async function answered(
  statement: string,
): Promise<{ readonly columns: number; readonly warnings: readonly string[] }> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: production runs the package under Node.js");
  const program = path.join(scratch, "program.mjs");
  writeFileSync(program, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, `--max-old-space-size=${OLD_SPACE_MIB}`, program, entry, String(port), statement], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`${howItFailed(child)}: ${stderr.slice(-600)}`);
  return JSON.parse(stdout) as { readonly columns: number; readonly warnings: readonly string[] };
}

const cut = (shown: string) =>
  `Showing ${shown} cells, because a matrix result is held to 250,000 cells. Use a larger step or a shorter range to see the rest.`;

describe("a large answer under Node", () => {
  test.each([
    ["500 series that share their instants", "shared[13h]", 81, "80 of 500 series and 249,600 of 1,560,000"],
    ["500 series with instants of their own", "offset[13h]", 9, "8 of 500 series and 199,680 of 780,000,000"],
    ["one series of a million samples", "one[1000000]", 1, "0 of 1 series and 0 of 1,000,000"],
    ["one whose label has a letter outside Latin-1", "one\u0131[1000000]", 1, "0 of 1 series and 0 of 1,000,000"],
  ])(
    "%s are read in 96 MiB",
    async (_name, statement, columns, shown) => {
      expect(await answered(statement)).toEqual({ columns, warnings: [cut(shown)] });
    },
    BOUND_MS,
  );
});
