/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers and browses them, and then meets answers made to
 * cost it its memory. Each child is bounded in memory and in time, and says how much it held at most.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { replay, treeCaptures, VERSIONS } from "../helpers/captures";
import { startServer, stopServers } from "../helpers/fake-server";
import { held, startRawServer, varint } from "../helpers/raw-server";
import { PASSWORD } from "../helpers/served";

const BOUND_MS = 120_000;
const MIB = 1_048_576;

let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "surrealdb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => {
  stopServers();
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
  ...context(), engine: "surrealdb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password, database: "shop", schema: "live" },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
let most = 0;
const note = () => { most = Math.max(most, process.memoryUsage().rss); };
const base = process.memoryUsage().rss;
setInterval(note, 5).unref();
const run = async (statement, { page = { unlimited: true }, first = false } = {}) => {
  const { results } = await impl.console.execute(handle, { statement, page }, context());
  let count = 0;
  for (const result of results) {
    if (first) await new Promise((done) => setTimeout(done, 1500));
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
      note();
      count += batch.rows.length;
      done = batch.done;
    }
    await result.close();
  }
  return count;
};
const print = async (answer) => {
  await impl.close(handle, context());
  console.log(JSON.stringify({ bun: process.versions.bun ?? null, answer, heldMiB: Math.round((most - base) / 1048576) }));
};
`;

const BROWSES = `${OPENS_A_CHILD}
const tree = (request) => impl.objects.tree(handle, request, context());
const { detail } = await tree({ action: "describe", path: ["shop", "live", "loose"], kind: "table" });
const { counts } = await tree({ action: "count", container: ["shop", "live"] });
const { parts } = await impl.objects.source(handle, { path: ["shop", "live", "person"], kind: "table" }, context());
await print([detail.columns.map(({ name }) => name), counts.table, parts.map(({ id }) => id)]);
`;

const runs = (statement: string, options = "{}", times = 1) => `${OPENS_A_CHILD}
await print(await run(${JSON.stringify(statement)}.repeat(${times}), ${options}).catch(({ message }) => message));
`;

/** Runs `program` in a Node.js child against `port`, and answers what it printed. */
async function printed(program: string, port: number, user = "reader") {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, "--max-old-space-size=512", file, entry, String(port), user, PASSWORD], {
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
  return JSON.parse(stdout) as { readonly bun: null; readonly answer: unknown; readonly heldMiB: number };
}

const BEGIN = held(1, [0x10, 1]);
const END = held(3, [0x08, 1]);
/** A part of the first statement's list, of a list already encoded. */
const part = (index: number, values: Buffer, last = false): Buffer =>
  held(2, Buffer.concat([Buffer.from([0x10]), varint(index), Buffer.from([0x18, last ? 3 : 2]), held(7, values)]));
const many = (count: number, value: Buffer): Buffer => Buffer.alloc(count * value.length, value);

/** What a value takes least of on the wire and most of in memory. */
const NONE = held(1, held(1, ""));
const LIST = held(1, held(20, ""));
const NUMBER = [0x20, 1] as const;
const TEXT = held(1, held(7, "x".repeat(MIB - 100)));
const object = (names: readonly string[]) =>
  held(1, held(19, Buffer.concat(names.map((name) => held(1, Buffer.concat([held(1, name), held(2, NUMBER)]))))));
/** Many records of one member and one of nearly as many as a result may have, so that each later row is as wide. */
const WIDE = Buffer.concat([many(30_000, object(["a"])), object(Array.from({ length: 9_900 }, (_, at) => `m${at}`))]);

/** An answer of `count` parts, each made when it is sent. */
const answerOf = (count: number, values: Buffer): readonly (Buffer | (() => Buffer))[] => [
  BEGIN,
  ...Array.from({ length: count }, (_, at) => () => part(at, values, at === count - 1)),
  END,
];

test(
  "the built bundle under Node.js opens a connection and browses it",
  async () => {
    const version = VERSIONS.at(-1) ?? "";
    const query = replay(treeCaptures(version), "root");
    const { port } = await startServer({ version: `surrealdb-${version}`, query });
    const { bun, answer } = await printed(BROWSES, port, "studio");
    expect(bun).toBeNull();
    expect(answer).toEqual([["id", "x", "y", "z"], { count: 6 }, ["definition", "parts"]]);
  },
  BOUND_MS,
);

/** As many values as one message may hold, by the count of its fields. */
const MOST = 1_249_000;

describe("an answer of many small values costs what it becomes", () => {
  test.each<[string, readonly (Buffer | (() => Buffer))[], string, (answer: unknown) => void]>([
    [
      "a read of 6,245,000 lists",
      answerOf(5, many(MOST, LIST)),
      runs("SELECT * FROM a"),
      (rows) => expect(rows).toBe(6_245_000),
    ],
    [
      "lists that are held",
      answerOf(5, many(MOST, LIST)),
      runs("CREATE a"),
      (rows) => expect(rows).toBeLessThan(200_000),
    ],
    [
      "values that are held",
      answerOf(5, many(MOST, NONE)),
      runs("CREATE a"),
      (rows) => expect(rows).toBeLessThan(200_000),
    ],
    [
      "rows as wide as a result may be",
      answerOf(3, WIDE),
      runs("SELECT * FROM a"),
      (rows) => expect(rows).toBe(90_003),
    ],
    ["wide rows that are held", answerOf(3, WIDE), runs("CREATE a"), (rows) => expect(rows).toBeLessThan(90_000)],
  ])(
    "%s",
    async (_, messages, program, holds) => {
      const { answer, heldMiB } = await printed(program, await startRawServer(messages));
      holds(answer);
      expect(heldMiB).toBeLessThan(800);
    },
    BOUND_MS,
  );
});

/** As many statements as a text of the most characters may have, or nearly. */
const STATEMENTS = 400_000;
/** The whole answer of the statement at `index`: a kind, and a value or an error. */
const answerAt = (index: number, kind: number, rest: Buffer) => (): Buffer =>
  held(2, Buffer.concat([Buffer.from([0x08]), varint(index), Buffer.from([0x18, kind]), rest]));

test(
  "an answer to each of many statements costs what is answered of them",
  async () => {
    const value = held(7, held(1, NUMBER));
    const messages = Array.from({ length: STATEMENTS }, (_, at) => answerAt(at, 1, value));
    const count = (field: number, id: number) => held(field, Buffer.concat([Buffer.from([id]), varint(STATEMENTS)]));
    const port = await startRawServer([count(1, 0x10), ...messages, count(3, 0x08)]);
    const { answer, heldMiB } = await printed(runs("1;", "{}", STATEMENTS), port);
    expect(answer).toBe(200);
    expect(heldMiB).toBeLessThan(250);
  },
  BOUND_MS,
);

test(
  "sixteen messages of 4 MiB wait for a reader as the bytes they are",
  async () => {
    const port = await startRawServer(answerOf(40, many(4, TEXT)));
    const { answer, heldMiB } = await printed(runs("SELECT * FROM a", "{ first: true }"), port);
    expect(answer).toBe(160);
    expect(heldMiB).toBeLessThan(300);
  },
  BOUND_MS,
);

describe("an answer past a bound is an error of the call", () => {
  test.each<[string, readonly (Buffer | (() => Buffer))[], string]>([
    ["fields and values", answerOf(1, many(1_300_000, NONE)), "holds more than 2,500,000 fields and values"],
    ["bytes in one message", answerOf(1, many(33, TEXT)), "larger than 32 MiB"],
    [
      "columns",
      answerOf(1, object(Array.from({ length: 10_001 }, (_, at) => `m${at}`))),
      "more than 10,000 different members",
    ],
  ])(
    "%s",
    async (_, messages, words) => {
      const { answer } = await printed(runs("SELECT * FROM a"), await startRawServer(messages));
      expect(answer).toContain(words);
    },
    BOUND_MS,
  );

  test.each<[string, readonly (Buffer | (() => Buffer))[]]>([
    ["bytes", answerOf(400, many(4, TEXT))],
    ["values", answerOf(3, many(MOST, NONE))],
  ])(
    "%s of a statement of the package's own",
    async (_, messages) => {
      const program = `${OPENS_A_CHILD}
const listed = impl.objects.tree(handle, { action: "list", container: ["shop", "live"], kind: "table" }, context());
await print(await listed.catch(({ message }) => message));
`;
      const { answer, heldMiB } = await printed(program, await startRawServer(messages));
      expect(answer).toBe("The answer is larger than 16 MiB, the most this package reads.");
      expect(heldMiB).toBeLessThan(600);
    },
    BOUND_MS,
  );
});
