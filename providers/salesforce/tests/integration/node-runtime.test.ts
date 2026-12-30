/**
 * The package under Node.js, as Studio's released image runs it, beside the Bun this suite runs under. A child loads
 * the source with this machine in an org's place, reads pages, stops a query, keeps the list that did not change, reads
 * the tree, and is refused answers that would cost it its memory. It is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { FIELDS } from "../helpers/credentials";
import { type FakeSalesforce, fakeSalesforce, type Interruption, type Recorded } from "../helpers/fake-salesforce";
import { orgOf } from "../helpers/org";
import { records } from "../helpers/run";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const BOUND_MS = 120_000;
const MIB = 1_048_576;

const answered = (list: string): string => `{"totalSize":1,"done":true,"records":[${list}]}`;
/** Answers to a query that cost too much, by the statement that gets them. */
const RESULTS: Readonly<Record<string, () => string>> = {
  "SELECT Parts FROM A": () => answered(`{"a":[${"0,".repeat(7 * MIB)}0]}`),
  "SELECT Deep FROM A": () => answered(`{"a":${"[".repeat(7 * MIB)}`),
  "SELECT Large FROM A": () => answered(`{"a":"${"x".repeat(33 * MIB)}"}`),
  "SELECT Columns FROM A": () => answered(`{${Array.from({ length: 400_000 }, (_, at) => `"c${at}":0`).join(",")}}`),
};
const DESCRIPTIONS: Readonly<Record<string, () => string>> = {
  Parts: () => `{"fields":[${"0,".repeat(3 * MIB)}0]}`,
  Deep: () => `{"fields":${"[".repeat(7 * MIB)}`,
  Large: () => `{"fields":"${"x".repeat(9 * MIB)}"}`,
  Fields: () => `{"fields":[${'{"name":"a","type":"int"},'.repeat(300_000)}{"name":"a","type":"int"}]}`,
};

function interrupt({ operation, statement = "", url }: Recorded): Interruption {
  if (operation === "query" && statement.includes("long")) return "silent";
  const body =
    operation === "query"
      ? RESULTS[statement]?.()
      : operation === "describe"
        ? DESCRIPTIONS[url.split("/").at(-3) as string]?.()
        : undefined;
  return body === undefined ? undefined : { body };
}

let scratch = "";
let server: FakeSalesforce;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "salesforce-node-runtime-"));
  await build({
    absWorkingDir: PACKAGE,
    stdin: {
      contents: 'export * from "./provider"; export { createDescribes } from "./describes";',
      resolveDir: path.join(PACKAGE, "src"),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: path.join(scratch, "provider.mjs"),
  });
  server = await fakeSalesforce({
    ...orgOf(["Account", "Contact"]),
    queries: { "SELECT Id, Name FROM Account": { records: records(4_500) } },
    lastModified: "Tue, 29 Dec 2026 10:00:00 GMT",
    unchanged: () => true,
    interrupt,
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the source reads, stops and refuses, and is not ended by an answer that costs too much",
  async () => {
    const program = path.join(scratch, "program.mjs");
    writeFileSync(
      program,
      `
import { lookup } from "node:dns";
import { createDescribes, salesforceProviderImpl } from ${JSON.stringify(pathToFileURL(path.join(scratch, "provider.mjs")).href)};
const call = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined }, socketEgress: { lookup: () => lookup } });
const said = (work) => work.then(() => "answered", ({ message }) => message);
const impl = salesforceProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port: ${server.port} } });
const { handle } = await impl.open({ ...call(), engine: "salesforce", connectionId: "node-runtime", connection: ${JSON.stringify(FIELDS)}, policy: {} });
const read = async (statement) => {
  const { results: [source] } = await impl.console.execute(handle, { statement, page: { unlimited: true } }, call());
  let rows = 0;
  try {
    for (let done = false; !done;) {
      const batch = await source.next({ maxRows: 1000, maxBytes: 8000000, measure: () => 1 });
      rows += batch.rows.length;
      done = batch.done;
    }
  } finally {
    await source.close();
  }
  return rows;
};
const rows = await read("SELECT Id, Name FROM Account;");
const long = said(impl.console.execute(handle, { statement: "SELECT Id FROM long", page: { limit: 50, offset: 0 }, runId: "a" }, call()));
await new Promise((resolve) => setTimeout(resolve, 200));
const stopped = await impl.console.cancel(handle, { runId: "a" }, call());
const refused = await said(read("SELECT Id FROM Account FOR VIEW"));
const results = {};
for (const statement of ${JSON.stringify(Object.keys(RESULTS))}) results[statement] = await said(read(statement));
const described = {};
for (const name of ["Account", ...${JSON.stringify(Object.keys(DESCRIPTIONS))}]) {
  described[name] = await said(impl.objects.tree(handle, { action: "describe", path: [name], kind: "standard" }, call()));
}
const many = await impl.objects.tree(handle, { action: "describeMany", container: [], kind: "standard" }, call());
let clock = 0;
const kept = createDescribes({ askList: handle.client.send, usage: handle.client.usage, now: () => clock });
await kept.list(AbortSignal.timeout(5000));
clock = 3600000;
const unchanged = (await kept.list(AbortSignal.timeout(5000))).length;
await impl.close(handle, call());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, rows, long: await long, stopped, refused, results, described, many: many.details.length, unchanged }));
`,
    );
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const child = Bun.spawn([node, "--max-old-space-size=256", program], {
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
    expect(JSON.parse(stdout)).toEqual({
      bun: null,
      rows: 4_500,
      long: expect.stringContaining("Salesforce was not told"),
      stopped: { cancelled: true },
      refused: expect.stringContaining("mark records as viewed"),
      results: {
        "SELECT Parts FROM A": expect.stringContaining("holds more than 3,000,000 values"),
        "SELECT Deep FROM A": expect.stringContaining("nests deeper than 200 levels"),
        "SELECT Large FROM A": expect.stringContaining("larger than 32 MiB"),
        "SELECT Columns FROM A": expect.stringContaining("more than 5,000 columns"),
      },
      described: {
        Account: "answered",
        Parts: expect.stringContaining("holds more than 3,000,000 values"),
        Deep: expect.stringContaining("nests deeper than 200 levels"),
        Large: expect.stringContaining("larger than 8 MiB"),
        Fields: expect.stringContaining("did not answer as the Salesforce API does"),
      },
      many: 2,
      unchanged: 2,
    });
    expect(server.requests.at(-1)?.headers["if-modified-since"]).toBe("Tue, 29 Dec 2026 10:00:00 GMT");
  },
  BOUND_MS,
);
