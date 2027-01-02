/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, reads a table and a source, and is refused
 * answers that would cost it its memory. Another child asks a server whose every answer is within its own bound for
 * what only their sum, or work on each pair of their members, would cost. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers } from "../helpers/captures";
import { ACCESS_KEY_ID, SECRET_ACCESS_KEY } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

const BOUND_MS = 250_000;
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

const KEYS = 170_000;
const named = (count: number) => Array.from({ length: count }, (_, at) => `k${at}`);
/** Descriptions of 150,000 attributes for each of 200 tables, one of `KEYS` keys, and few bytes that make many cells. */
const LARGE: Readonly<Record<string, Handler>> = {
  ListTables: { body: { TableNames: named(200) } },
  DescribeTable: ({ body }) => {
    if (body.TableName !== "keys") return { body: manyAttributes };
    const names = named(KEYS);
    const KeySchema = names.map((AttributeName) => ({ AttributeName, KeyType: "HASH" }));
    const AttributeDefinitions = names.map((AttributeName) => ({ AttributeName, AttributeType: "S" }));
    return { body: { Table: { KeySchema, AttributeDefinitions } } };
  },
  Scan: ({ body }) => {
    if (body.TableName === "keys") return { body: { Items: [] } };
    const wide = Object.fromEntries(named(1_000).map((name) => [name, { NULL: true }]));
    return { body: { Items: [wide, ...Array.from({ length: 200_000 }, () => ({}))] } };
  },
};
const manyAttributes = JSON.stringify({
  Table: { AttributeDefinitions: named(150_000).map((AttributeName) => ({ AttributeName, AttributeType: "S" })) },
});

/** A table of 12 items of just under 400 KB, three to a page: a list of maps of one member, named by a number. */
const maps = `[${`{"M":{"34":{"N":"1"}}},`.repeat(44_999)}{"M":{"34":{"N":"1"}}}]`;
const manyMaps: Handler = ({ body }) => {
  const from = Number((body.ExclusiveStartKey as { readonly id: { readonly S: string } } | undefined)?.id.S ?? 0);
  const items = [from, from + 1, from + 2].map((id) => `{"id":{"S":"${id}"},"doc":{"L":${maps}}}`);
  const goesOn = from + 3 < 12 ? `,"LastEvaluatedKey":{"id":{"S":"${from + 3}"}}` : "";
  return { body: `{"Items":[${items.join(",")}]${goesOn}}` };
};

let scratch = "";
let server: FakeServer;
let large: FakeServer;
let many: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dynamodb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeServer({ ...capturedAnswers("local"), GetItem: hostile });
  large = await fakeServer(LARGE);
  many = await fakeServer({ ...capturedAnswers("local"), Scan: manyMaps });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  await large.close();
  await many.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record: as the host does after admission, with Node's own lookup as the egress service. */
const OPENS = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 240000, signal: AbortSignal.timeout(240000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "dynamodb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
`;

const READS = `${OPENS}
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

/** Prints how each call ends, and how long the description took. */
const ASKS_MUCH = `${OPENS}
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const many = await ended(impl.objects.tree(handle, { action: "describeMany", container: [], kind: "table" }, context()));
const panel = await ended(impl.monitoring.panel(handle, { panel: "tables" }, context()));
const started = performance.now();
const { detail } = await impl.objects.tree(handle, { action: "describe", path: ["keys"], kind: "table" }, context());
const ms = performance.now() - started;
const statement = JSON.stringify({ Scan: { TableName: "wide", Limit: 1000000 } });
const wide = await ended(impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context()));
await impl.close(handle, context());
console.log(JSON.stringify({ many, panel, columns: detail.columns.length, ms, wide }));
`;

/**
 * Prints how many rows a read of the whole table answers, and how many ten that wait side by side do: of a page with a
 * limit of its own, and of the table.
 */
const READS_MANY = `${OPENS}
const open = async (more) => {
  const statement = JSON.stringify({ Scan: { TableName: "maps", ...more } });
  return (await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context())).results[0];
};
// Taken from the promise by a function, since a variable here would keep its rows until the next batch came.
const counted = ({ rows, done }) => ({ count: rows.length, done });
const rowsOf = async (source) => {
  let rows = 0;
  for (let done = false; !done;) {
    const batch = await source.next({ maxRows: 500, maxBytes: 1048576, measure: () => 400000 }).then(counted);
    rows += batch.count;
    ({ done } = batch);
  }
  await source.close();
  return rows;
};
const table = await rowsOf(await open({}));
const waiting = async (more) => {
  const sources = await Promise.all(Array.from({ length: 10 }, () => open(more)));
  let rows = 0;
  for (const source of sources) rows += await rowsOf(source);
  return rows;
};
const pages = await waiting({ Limit: 3 });
const tables = await waiting({});
await impl.close(handle, context());
console.log(JSON.stringify({ table, pages, tables }));
`;

/** Runs `program` in a Node.js child against `of`, and answers what it printed. */
async function printed(program: string, of: FakeServer, space = 256): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, program);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn(
    [node, `--max-old-space-size=${space}`, file, entry, String(of.port), ACCESS_KEY_ID, SECRET_ACCESS_KEY],
    { stdout: "pipe", stderr: "pipe", timeout: 240_000 },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout);
}

test(
  "the built bundle under Node.js opens a connection and reads a table and a source, and refuses hostile answers",
  async () => {
    expect(await printed(READS, server)).toEqual({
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

test(
  "answers within their own bound cost neither the memory of their sum nor the time of their square",
  async () => {
    const asked = (await printed(ASKS_MUCH, large)) as { readonly ms: number };
    const over = "The answers to this call are larger than 32 MiB together, the most one call may take.";
    expect(asked).toMatchObject({
      many: over,
      panel: over,
      columns: KEYS,
      wide: "This answer makes more than 10,000,000 cells. Ask for fewer items with Limit, or for fewer attributes.",
    });
    // Under a second where it was measured; a scan of the keys for each attribute took 25.
    expect(asked.ms).toBeLessThan(10_000);
  },
  BOUND_MS,
);

test(
  "items of very many small values are read in little more memory than those of one item take",
  async () => {
    expect(await printed(READS_MANY, many)).toEqual({ table: 12, pages: 30, tables: 120 });
  },
  BOUND_MS,
);
