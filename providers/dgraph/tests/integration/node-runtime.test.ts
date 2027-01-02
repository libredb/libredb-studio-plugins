/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers and reads rows. Others read answers that would
 * cost their memory, one without an end among them, and a long one of small rows. Each child is bounded in memory and
 * in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers } from "../helpers/captures";
import { QUERIES as TEXTS } from "../helpers/every-call";
import { type FakeServer, fakeServer, type Handler, QUERIES, textOf } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const SMALL_ROWS = 1_000_000;

/** Writes `count` times `piece`, as fast as it is read, and then `end`. */
function pour(
  response: ServerResponse,
  { begin, piece, count, end }: Record<"begin" | "piece" | "end", string> & { count: number },
): undefined {
  response.writeHead(200, { "content-type": "application/json" });
  response.write(begin);
  let sent = 0;
  const more = (): void => {
    while (sent < count && !response.destroyed) {
      sent += 1;
      if (!response.write(piece)) return void response.once("drain", more);
    }
    response.end(end);
  };
  more();
  return undefined;
}

/** Answers by the name of the query's one block. */
const ANSWERS: Readonly<Record<string, (response: ServerResponse) => undefined>> = {
  // Each row has one list of very many parts, one just within the bound of a row and one without an end.
  parts: (response) =>
    pour(response, { begin: '{"data":{"parts":[{"list":[{}', piece: ",{}".repeat(MIB / 4), count: 20, end: "]}]}}" }),
  endless: (response) =>
    pour(response, { begin: '{"data":{"endless":[{"text":"', piece: "x".repeat(MIB), count: 256, end: '"}]}}' }),
  deep: (response) => pour(response, { begin: '{"data":{"deep":[{"list":', piece: "[".repeat(MIB), count: 4, end: "" }),
  small: (response) =>
    pour(response, {
      begin: '{"data":{"small":[{"uid":"0x0","age":0}',
      piece: ',{"uid":"0x12345","name":"a name","age":5}'.repeat(1_000),
      count: SMALL_ROWS / 1_000,
      end: "]}}",
    }),
};

const hostile: Handler = (request, response) => {
  const [, block = ""] = /^\{ (\w+)\(/.exec(textOf(request)) ?? [];
  return ANSWERS[block]?.(response) ?? (response.headersSent ? undefined : { body: { data: {} } });
};

let scratch = "";
let captured: FakeServer;
let large: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dgraph-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  captured = await fakeServer(capturedAnswers("25.5.2"));
  large = await fakeServer({ [QUERIES]: hostile });
}, BOUND_MS);

afterAll(async () => {
  await captured.close();
  await large.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record: as the host does after admission, with Node's own lookup as the egress service. */
const OPENS_A_CHILD = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, ...texts] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "dgraph", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port) },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  let [count, first, done] = [0, undefined, false];
  while (!done) {
    const batch = await result.next({ maxRows: 10000, maxBytes: 8388608, measure: () => 100 });
    first ??= batch.rows[0];
    count += batch.rows.length;
    done = batch.done;
  }
  await result.close();
  return { count, first };
};
`;

const READS = `${OPENS_A_CHILD}
const [{ count, first }] = [await read(texts[0])];
const { counts } = await impl.objects.tree(handle, { action: "count", container: [] }, context());
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, count, name: first.includes("Ada"), types: counts.type.count }));
`;

/** Prints how each text ends, and how far the memory of the process went over what it was before the first. */
const MEASURES = `${OPENS_A_CHILD}
import { resourceUsage } from "node:process";
await new Promise((resume) => setTimeout(resume, 200));
const before = process.memoryUsage.rss();
const ends = [];
for (const text of texts) {
  ends.push(await read(text).then(({ count, first }) => [count, typeof first[0] === "string" ? first[0].length : 0], ({ message }) => message));
}
await impl.close(handle, context());
console.log(JSON.stringify({ ends, overMiB: Math.round((resourceUsage().maxRSS * 1024 - before) / 1048576) }));
`;

/** Runs `program` in a Node.js child against `of`, and answers what it printed. */
async function printed(program: string, of: FakeServer, ...texts: string[]): Promise<Record<string, unknown>> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, "--max-old-space-size=192", file, entry, String(of.port), ...texts], {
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
  return JSON.parse(stdout) as Record<string, unknown>;
}

test(
  "the built bundle under Node.js opens a connection, and reads rows and the tree",
  async () => {
    expect(await printed(READS, captured, TEXTS.values)).toEqual({ bun: null, count: 1, name: true, types: 3 });
  },
  BOUND_MS,
);

const TOO_LARGE = expect.stringContaining("One row is larger than 16 MiB");

test(
  "rows that would cost the memory of the process are shown as a text or refused",
  async () => {
    const { ends, overMiB } = await printed(
      MEASURES,
      large,
      "{ parts(func: uid(1)) { list } }",
      "{ endless(func: uid(1)) { text } }",
      "{ deep(func: uid(1)) { list } }",
    );
    expect(ends).toEqual([
      [1, expect.any(Number)],
      TOO_LARGE,
      expect.stringContaining("nested deeper than 250 levels"),
    ]);
    console.log(`three hostile rows took ${overMiB} MiB`);
    expect(overMiB).toBeLessThan(200);
  },
  BOUND_MS,
);

test(
  "a long answer of small rows is read in the memory of a part of it",
  async () => {
    const { ends, overMiB } = await printed(MEASURES, large, "{ small(func: has(age)) { uid name age } }");
    expect(ends).toEqual([[SMALL_ROWS + 1, 3]]);
    console.log(`${SMALL_ROWS} small rows took ${overMiB} MiB`);
    expect(overMiB).toBeLessThan(200);
  },
  BOUND_MS,
);
