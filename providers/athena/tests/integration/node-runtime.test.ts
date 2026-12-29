/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the fake Athena, runs a statement, stops another and reads a table, and
 * is refused answers that would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { ACCESS_KEY_ID, SECRET_ACCESS_KEY } from "../helpers/credentials";
import { type FakeAthena, fakeAthena } from "../helpers/fake-athena";
import type { Answer, Handler } from "../helpers/fake-server";
import { NUMBERS, numbers } from "../helpers/statements";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** Answers that end the read before they are parsed or whole, by the table a request names. */
const hostile: Handler = ({ body }, response) => {
  if (body.TableName === "parts") return { body: `{"TableMetadata":[${"0,".repeat(7 * MIB)}0]}` };
  if (body.TableName === "deep") return { body: `{"TableMetadata":${"[".repeat(7 * MIB)}` };
  if (body.TableName === "wide") {
    return { body: `{"TableMetadata":{"Name":"wide","Columns":[${'{"Name":"a"},'.repeat(1_400_000)}{"Name":"a"}]}}` };
  }
  if (body.TableName === "people") {
    return { body: { TableMetadata: { Name: "people", Columns: [{ Name: "id", Type: "bigint" }] } } };
  }
  response.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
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

/**
 * Results that are small on the wire and large in memory: columns by the hundred thousand under rows that leave out
 * their cells, and columns without a name, by the statement that asks for each.
 */
const WIDE: Readonly<Record<string, { readonly columns: number; readonly rows: number; readonly column: string }>> = {
  "SELECT 'rows'": { columns: 100_000, rows: 501, column: '{"Name":"a"}' },
  "SELECT 'columns'": { columns: 500_000, rows: 501, column: '{"Name":"a"}' },
  "SELECT 'more columns'": { columns: 1_400_000, rows: 501, column: '{"Name":"a"}' },
  "SELECT 'nameless'": { columns: 1_400_000, rows: 0, column: "{}" },
  "SELECT 'more nameless'": { columns: 2_900_000, rows: 0, column: "{}" },
};

function wide(statement: string): string | undefined {
  const { columns, rows, column } = WIDE[statement] ?? {};
  if (columns === undefined || rows === undefined) return undefined;
  const Rows = Array.from({ length: rows }, () => '{"Data":[]}').join(",");
  const ColumnInfo = `${`${column},`.repeat(columns - 1)}${column}`;
  return `{"ResultSet":{"Rows":[${Rows}],"ResultSetMetadata":{"ColumnInfo":[${ColumnInfo}]}}}`;
}

/** Pages of fifty tables of ten thousand columns each, without an end. */
let tables = 0;
const manyColumns: Handler = () => {
  const table = `{"Name":"t","Columns":[${'{"Name":"a"},'.repeat(9_999)}{"Name":"a"}]}`;
  tables += 1;
  return { body: `{"NextToken":"t${tables}","TableMetadataList":[${`${table},`.repeat(49)}${table}]}` };
};

let scratch = "";
let server: FakeAthena;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "athena-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeAthena({
    catalogs: { AwsDataCatalog: { Type: "GLUE", databases: { shop: [] } } },
    script: (sql) => (sql.includes("long") ? { polls: 999 } : { columns: NUMBERS, rows: numbers(3) }),
  });
  server.answers.GetTableMetadata = hostile;
  server.answers.ListTableMetadata = manyColumns;
  const results = server.answers.GetQueryResults as (...given: unknown[]) => Answer;
  server.answers.GetQueryResults = (request, response) => {
    const body = wide(server.executions.get(String(request.body.QueryExecutionId))?.query ?? "");
    return body === undefined ? results(request, response) : { body };
  };
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password, statements] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "athena", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: true, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const page = { limit: 501, offset: 0 };
const said = (work) => work.then(() => "answered", ({ message }) => message);
const { results: [result] } = await impl.console.execute(handle, { statement: "SELECT n FROM t;", page }, context());
const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
await result.close();
const long = said(impl.console.execute(handle, { statement: "SELECT 'long'", page, runId: "a" }, context()));
await new Promise((resolve) => setTimeout(resolve, 200));
const stopped = await impl.console.cancel(handle, { runId: "a" }, context());
const write = await said(impl.console.execute(handle, { statement: "DROP TABLE t", page }, context()));
const described = [];
for (const name of ["people", "parts", "deep", "endless", "wide"]) {
  described.push(await said(impl.objects.tree(handle, { action: "describe", path: ["AwsDataCatalog", "shop", name], kind: "table" }, context())));
}
const many = await impl.objects.tree(handle, { action: "describeMany", container: ["AwsDataCatalog", "shop"], kind: "table" }, context());
const read = [];
for (const statement of JSON.parse(statements)) {
  read.push(await said((async () => {
    const { results: [source] } = await impl.console.execute(handle, { statement, page }, context());
    try {
      await source.next({ maxRows: 1000, maxBytes: 8000000, measure: () => 1 });
    } finally {
      await source.close();
    }
  })()));
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, rows, long: await long, stopped, write, described, read, many: many.truncated.reason }));
`;

test(
  "the built bundle under Node.js runs, stops and refuses statements, and refuses hostile answers",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn(
      [
        node,
        "--max-old-space-size=256",
        file,
        entry,
        String(server.port),
        ACCESS_KEY_ID,
        SECRET_ACCESS_KEY,
        JSON.stringify(Object.keys(WIDE)),
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      rows: [[0], [1], [2]],
      long: "The statement was cancelled. It had scanned 0 B, which is billed unless the workgroup has reserved capacity.",
      stopped: { cancelled: true },
      write: expect.stringMatching(/Nothing was sent\.$/),
      described: [
        "answered",
        "The answer holds more than 3,000,000 values, the most one request may take. Select fewer columns.",
        "The answer nests deeper than 200 levels, which no answer of Athena's does.",
        "The answer is larger than 32 MiB, the most one request may take.",
        "The table has more than 100,000 columns, the most this provider reads.",
      ],
      many: expect.stringMatching(/^The first \d+ that Athena listed are described\.$/),
      read: [
        "A page of this result holds more than 3,000,000 cells, the most it may. Select fewer columns, or fewer rows with a LIMIT.",
        "The result has more than 100,000 columns, the most this provider reads. Select fewer columns.",
        "The result has more than 100,000 columns, the most this provider reads. Select fewer columns.",
        "The result has more than 100,000 columns, the most this provider reads. Select fewer columns.",
        "The answer holds more than 3,000,000 values, the most one request may take. Select fewer columns.",
      ],
    });
  },
  BOUND_MS,
);
