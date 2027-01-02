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
import { replay } from "../helpers/captures";
import { type FakeServer, fakeServer } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const SMALL_ROWS = 2_000_000;
const MOST_MIB = 150;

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

const head = (name: string, type: unknown): string =>
  `{"cols":["${name}"],"col_types":[${JSON.stringify(type)}],"rows":[`;

/** Answers by the statement. */
const ANSWERS: Readonly<Record<string, (response: ServerResponse) => undefined>> = {
  // One row of very many empty parts, just within the bound of a row.
  "select parts": (response) =>
    pour(response, {
      begin: `${head("a", 12)}[[{}`,
      piece: ",{}".repeat(MIB / 4),
      count: 20,
      end: ']]],"rowcount":1}',
    }),
  "select objects": (response) =>
    pour(response, {
      begin: `${head("a", 12)}[[{}`,
      piece: `,{${Array.from({ length: 999 }, (_, at) => `"${at.toString(36)}":{}`).join(",")}}`,
      count: 1_600,
      end: ']]],"rowcount":1}',
    }),
  "select endless": (response) =>
    pour(response, { begin: `${head("a", 4)}["`, piece: "x".repeat(MIB), count: 256, end: '"]],"rowcount":1}' }),
  "select deep": (response) =>
    pour(response, { begin: `${head("a", 12)}[`, piece: "[".repeat(MIB), count: 4, end: "" }),
  "select small": (response) =>
    pour(response, {
      begin: '{"cols":["id","num","name","at"],"col_types":[10,22,4,11],"rows":[[0,0.10,"",0]',
      piece:
        ',[9007199254740993,1.10,"a name that is longer than one of most rows, as long as a line of a log and a little more",1709210096789]'.repeat(
          1_000,
        ),
      count: SMALL_ROWS / 1_000,
      end: `],"rowcount":${SMALL_ROWS + 1}}`,
    }),
};

let scratch = "";
let captured: FakeServer;
let large: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "cratedb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  captured = await fakeServer(replay("6.5.4"));
  large = await fakeServer(
    Object.fromEntries(
      Object.entries(ANSWERS).map(([sql, answer]) => [
        sql,
        (_request: unknown, response: ServerResponse) => answer(response),
      ]),
    ),
  );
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
  ...context(), engine: "cratedb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port) },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  let [count, first, last, done] = [0, undefined, undefined, false];
  while (!done) {
    const batch = await result.next({ maxRows: 10000, maxBytes: 8388608, measure: () => 100 });
    first ??= batch.rows[0];
    last = batch.rows.at(-1) ?? last;
    count += batch.rows.length;
    done = batch.done;
  }
  await result.close();
  return { count, first, last };
};
`;

const READS = `${OPENS_A_CHILD}
const { count, last } = await read(texts[0]);
const { containers } = await impl.objects.tree(handle, { action: "containers" }, context());
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, count, id: last[0], schemas: containers.length }));
`;

/** Prints how each text ends, and how far the memory of the process went over what it was before the first. */
const MEASURES = `${OPENS_A_CHILD}
import { resourceUsage } from "node:process";
await new Promise((resume) => setTimeout(resume, 200));
const before = process.memoryUsage.rss();
const ends = [];
for (const text of texts) {
  ends.push(await read(text).then(({ count, last }) => [count, typeof last[0] === "string" ? last[0].length : Array.isArray(last[0])], ({ message }) => message));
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
    expect(await printed(READS, captured, "select * from ty order by id")).toEqual({
      bun: null,
      count: 2,
      id: "9007199254740993",
      schemas: 7,
    });
  },
  BOUND_MS,
);

test.each<[string, unknown]>([
  ["select parts", [1, 5 * 3 * MIB + 4]],
  ["select objects", [1, expect.any(Number)]],
  ["select endless", expect.stringContaining("One row is larger than 16 MiB")],
  ["select deep", "The answer broke off before its end, so the rows shown are not all."],
  ["select small", [SMALL_ROWS + 1, 16]],
])(
  "%j is read or refused in the memory of a part of it",
  async (text, end) => {
    const { ends, overMiB } = await printed(MEASURES, large, text);
    console.log(`${text} took ${String(overMiB)} MiB`, JSON.stringify(ends));
    expect(ends).toEqual([end]);
    expect(overMiB).toBeLessThan(MOST_MIB);
  },
  BOUND_MS,
);
