/**
 * The package under Node.js, as Studio's released image runs it, beside the Bun this suite runs under. A child loads
 * the built bundle, which reaches Databricks' own hosts alone, so all it can show here is which name it asks for. A
 * second child loads the same source with this machine in a workspace's place, runs a statement, stops another, reads
 * the tree, and is refused answers that would cost it its memory. Both are bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { TOKEN_FIELDS } from "../helpers/credentials";
import { type FakeDatabricks, fakeDatabricks, type Interruption, type Recorded } from "../helpers/fake-databricks";
import { NUMBERS, numbers } from "../helpers/statements";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const BOUND_MS = 120_000;
const MIB = 1_048_576;

/** Answers that end the read before they are parsed or whole, by the table a request names. */
const TABLES: Readonly<Record<string, () => string>> = {
  parts: () => `{"name":[${"0,".repeat(7 * MIB)}0]}`,
  deep: () => `{"name":${"[".repeat(7 * MIB)}`,
  large: () => `{"name":"${"x".repeat(33 * MIB)}"}`,
  wide: () => `{"name":"wide","columns":[${'{"name":"a"},'.repeat(1_400_000)}{"name":"a"}]}`,
};
const succeeded = (columns: string, rows: string) =>
  `{"statement_id":"s","status":{"state":"SUCCEEDED"},"manifest":{"schema":{"columns":[${columns}]}},"result":{"chunk_index":0,"data_array":[${rows}]}}`;
const COLUMN = '{"name":"a","type_name":"INT"}';
/** Results that are small on the wire and large in memory: many columns, under rows that leave out their cells. */
const RESULTS: Readonly<Record<string, () => string>> = {
  "SELECT 'rows'": () => succeeded(`${`${COLUMN},`.repeat(99_999)}${COLUMN}`, `${"[],".repeat(500)}[]`),
  "SELECT 'columns'": () => succeeded(`${`${COLUMN},`.repeat(499_999)}${COLUMN}`, "[]"),
  "SELECT 'nameless'": () => succeeded(`${"{},".repeat(1_400_000)}{}`, ""),
};

let scratch = "";
let server: FakeDatabricks;

function interrupt({ operation, path: asked, query }: Recorded): Interruption {
  if (operation === "table") {
    const body = TABLES[asked.split(".").at(-1) as string]?.();
    return body === undefined ? undefined : { body };
  }
  if (operation === "status") {
    const body = RESULTS[server.statements.get(asked.split("/").at(-1) as string)?.sql ?? ""]?.();
    return body === undefined ? undefined : { body };
  }
  if (operation === "tables") {
    // Parts of fifty tables of ten thousand columns each, without an end.
    const table = `{"name":"t","table_type":"MANAGED","columns":[${'{"name":"a"},'.repeat(9_999)}{"name":"a"}]}`;
    const next = Number(query.get("page_token") ?? 0) + 1;
    return { body: `{"next_page_token":"${next}","tables":[${`${table},`.repeat(49)}${table}]}` };
  }
  return undefined;
}

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "databricks-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  await build({
    absWorkingDir: PACKAGE,
    entryPoints: ["src/provider.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: path.join(scratch, "provider.mjs"),
  });
  server = await fakeDatabricks({
    catalogs: { main: { schemas: { sales: { tables: [{ name: "orders", columns: [] }] } } } },
    script: (sql) =>
      sql.includes("long") ? { ms: 60_000 } : { columns: NUMBERS, chunks: [numbers(2), numbers(1, 3)] },
    interrupt,
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** What a child of Node.js prints as JSON, its program bounded in memory and in time. */
async function underNode(program: string): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, `${crypto.randomUUID()}.mjs`);
  writeFileSync(file, program);
  const child = Bun.spawn([node, "--max-old-space-size=256", file], {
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

const imported = (file: string) => JSON.stringify(pathToFileURL(path.join(scratch, file)).href);
/** What the host hands an open, but for the egress service. */
const OPENING = `
const call = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined }, socketEgress });
const opening = () => ({
  ...call(), engine: "databricks", connectionId: "node-runtime", connection: ${JSON.stringify(TOKEN_FIELDS)},
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: true, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const said = (work) => work.then(() => "answered", ({ message }) => message);
`;

test(
  "the built bundle loads and asks the egress service for the workspace's name alone",
  async () => {
    const printed = await underNode(`
import record from ${imported("out/dist/index.mjs")};
const asked = [];
const refusal = new Error("refused by the egress service");
const socketEgress = { lookup: (host) => { asked.push(host); throw refusal; } };
${OPENING}
const same = await record.impl.open(opening()).then(() => false, (error) => error === refusal);
const elsewhere = { ...opening(), connection: { ...opening().connection, host: "127.0.0.1" } };
const refused = await said(record.impl.open(elsewhere));
console.log(JSON.stringify({ bun: process.versions.bun ?? null, asked, same, refused }));
`);
    expect(printed).toEqual({
      bun: null,
      asked: [TOKEN_FIELDS.host],
      same: true,
      refused: expect.stringContaining("This is no address of a Databricks workspace."),
    });
  },
  BOUND_MS,
);

test(
  "the source runs, stops and refuses statements, and refuses answers that cost too much",
  async () => {
    const printed = await underNode(`
import { lookup } from "node:dns";
import { databricksProviderImpl } from ${imported("provider.mjs")};
const socketEgress = { lookup: () => lookup };
${OPENING}
const impl = databricksProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port: ${server.port} } });
const { handle } = await impl.open(opening());
const page = { limit: 501, offset: 0 };
const read = async (statement) => {
  const { results: [source] } = await impl.console.execute(handle, { statement, page }, call());
  const rows = [];
  try {
    for (let done = false; !done;) {
      const batch = await source.next({ maxRows: 1000, maxBytes: 8000000, measure: () => 1 });
      rows.push(...batch.rows);
      done = batch.done;
    }
  } finally {
    await source.close();
  }
  return rows;
};
const rows = await read("SELECT n FROM t;");
const long = said(impl.console.execute(handle, { statement: "SELECT 'long'", page, runId: "a" }, call()));
await new Promise((resolve) => setTimeout(resolve, 200));
const stopped = await impl.console.cancel(handle, { runId: "a" }, call());
const write = await said(impl.console.execute(handle, { statement: "DROP TABLE t", page }, call()));
const described = {};
for (const name of ["orders", ...${JSON.stringify(Object.keys(TABLES))}]) {
  described[name] = await said(impl.objects.tree(handle, { action: "describe", path: ["main", "sales", name], kind: "table" }, call()));
}
const many = await impl.objects.tree(handle, { action: "describeMany", container: ["main", "sales"], kind: "table" }, call());
const results = {};
for (const statement of ${JSON.stringify(Object.keys(RESULTS))}) results[statement] = await said(read(statement));
await impl.close(handle, call());
console.log(JSON.stringify({ rows, long: await long, stopped, write, described, results, many: many.truncated.reason }));
`);
    expect(printed).toEqual({
      rows: [[1], [2], [3]],
      long: expect.stringContaining("cancelled"),
      stopped: { cancelled: true },
      write: expect.stringMatching(/Nothing was sent\.$/),
      described: {
        orders: "answered",
        parts: expect.stringContaining("holds more than 3,000,000 values"),
        deep: expect.stringContaining("nests deeper than 200 levels"),
        large: expect.stringContaining("larger than 32 MiB"),
        wide: expect.stringContaining("more than 100,000 columns"),
      },
      results: {
        "SELECT 'rows'": "The answer does not have the shape of a result.",
        "SELECT 'columns'": expect.stringContaining("more than 100,000 columns"),
        "SELECT 'nameless'": expect.stringContaining("more than 100,000 columns"),
      },
      many: expect.stringMatching(/^The first \d+ that Unity Catalog listed are described\.$/),
    });
    expect(server.states().filter((state) => state === "RUNNING")).toEqual([]);
  },
  BOUND_MS,
);
