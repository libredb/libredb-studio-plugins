/**
 * The built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a child
 * opens its record on the scripted server, runs, reads, stops and refuses statements, walks the tree, and is refused
 * answers that would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD_FIELDS } from "../helpers/credentials";
import { type FakeDremio, fakeDremio, type Interruption, type Recorded } from "../helpers/fake-dremio";
import { NUMBERS, numbers } from "../helpers/statements";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const SCHEMA = '"schema":[{"name":"n","type":{"name":"VARCHAR"}}]';

/** Answers of a result that end the read before they are parsed or whole, by the statement that asks for them. */
const RESULTS: Readonly<Record<string, () => string>> = {
  "SELECT 'large'": () => `{"rowCount":1,${SCHEMA},"rows":[{"n":"${"x".repeat(33 * MIB)}"}]}`,
  "SELECT 'deep'": () => `{"rowCount":1,${SCHEMA},"rows":[{"n":${"[".repeat(7 * MIB)}`,
  "SELECT 'wide'": () => `{"rowCount":0,"schema":[${'{"name":"a"},'.repeat(1_400_000)}{"name":"a"}],"rows":[]}`,
  "SELECT 'many'": () => `{"rowCount":1,${SCHEMA},"rows":[{"n":[${"0,".repeat(7 * MIB)}0]}]}`,
  "SELECT 'more'": () => `{"rowCount":500,${SCHEMA},"rows":[${"{},".repeat(9 * MIB)}{}]}`,
};
/** What the reading of each says. */
const SAID: Readonly<Record<string, unknown>> = {
  "SELECT 'large'": expect.stringContaining("larger than 32 MiB"),
  "SELECT 'deep'": "The answer does not have the shape of a result.",
  "SELECT 'wide'": expect.stringContaining("6,400 columns"),
  // A long list is one text, which fits.
  "SELECT 'many'": "answered",
  "SELECT 'more'": "The answer does not have the shape of a result.",
};
/** Answers of an entry of the catalog, by its name. */
const ENTRIES: Readonly<Record<string, () => string>> = {
  parts: () => `{"path":["lake","parts"],"fields":[${"0,".repeat(7 * MIB)}0]}`,
  deep: () => `{"path":${"[".repeat(7 * MIB)}`,
  large: () => `{"path":["${"x".repeat(33 * MIB)}"]}`,
};

let scratch = "";
let server: FakeDremio;

function interrupt({ operation, url }: Recorded): Interruption {
  const parts = url.replace(/\?.*/, "").split("/");
  if (operation === "results") {
    const body = RESULTS[server.jobs.get(parts.at(-2) as string)?.sql ?? ""]?.();
    return body === undefined ? undefined : { body };
  }
  if (operation !== "entry") return undefined;
  const body = ENTRIES[parts.at(-1) as string]?.();
  return body === undefined ? undefined : { body };
}

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dremio-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  server = await fakeDremio({
    catalog: [
      { path: ["lake"], type: "CONTAINER", containerType: "SOURCE" },
      { path: ["lake", "orders"], type: "DATASET", datasetType: "PROMOTED", fields: [] },
    ],
    script: (sql) => (sql.includes("long") ? { ms: 60_000 } : { columns: NUMBERS, rows: numbers(700) }),
    interrupt,
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** What a child of Node.js prints as JSON. */
async function underNode(program: string): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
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

/** Opens the built record in a child, runs `work` there on its handle, and answers what that prints. */
async function onRecord(work: string): Promise<unknown> {
  const entry = pathToFileURL(path.join(scratch, "out/dist/index.mjs")).href;
  const connection = { ...PASSWORD_FIELDS, host: "127.0.0.1", port: server.port, allowInsecureAuth: true };
  const printed = await underNode(`
import { lookup } from "node:dns";
import record from ${JSON.stringify(entry)};
const { impl } = record;
const call = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined }, socketEgress: { lookup: () => lookup } });
const { handle } = await impl.open({
  ...call(), engine: "dremio", connectionId: "node-runtime", connection: ${JSON.stringify(connection)},
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: true, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const said = (work) => work.then(() => "answered", ({ message }) => message);
const read = async (statement) => {
  const { results: [source] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, call());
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
const printed = await (async () => {${work}})();
await impl.close(handle, call());
console.log(JSON.stringify(printed));
`);
  expect(server.states().filter((state) => state === "RUNNING")).toEqual([]);
  expect(server.logins.size).toBe(0);
  return printed;
}

test(
  "the built bundle under Node.js runs, stops and refuses statements",
  async () => {
    const printed = await onRecord(`
const rows = await read("SELECT n FROM t;");
const long = said(impl.console.execute(handle, { statement: "SELECT 'long'", page: { limit: 5, offset: 0 }, runId: "a" }, call()));
await new Promise((resolve) => setTimeout(resolve, 200));
const stopped = await impl.console.cancel(handle, { runId: "a" }, call());
const write = await said(read("DROP TABLE t"));
const bun = process.versions.bun ?? null;
return { bun, count: rows.length, last: rows.at(-1), long: await long, stopped, write };
`);
    expect(printed).toEqual({
      bun: null,
      count: 700,
      last: [700],
      long: "Dremio stopped the statement.",
      stopped: { cancelled: true },
      write: expect.stringMatching(/Nothing was sent\.$/),
    });
  },
  BOUND_MS,
);

test(
  "it refuses entries of the catalog that cost too much",
  async () => {
    const printed = await onRecord(`
const described = {};
for (const name of ["orders", ...${JSON.stringify(Object.keys(ENTRIES))}]) {
  described[name] = await said(impl.objects.tree(handle, { action: "describe", path: ["lake", name], kind: "table" }, call()));
}
return described;
`);
    expect(printed).toEqual({
      orders: "answered",
      parts: expect.stringContaining("more than 1,000,000 values"),
      deep: expect.stringContaining("deeper than 64 levels"),
      large: expect.stringContaining("larger than 32 MiB"),
    });
  },
  BOUND_MS,
);

test.each(Object.keys(RESULTS))(
  "it ends the reading of an answer that costs too much: %s",
  async (statement) => {
    expect(await onRecord(`return said(read(${JSON.stringify(statement)}));`)).toEqual(SAID[statement]);
  },
  BOUND_MS,
);
