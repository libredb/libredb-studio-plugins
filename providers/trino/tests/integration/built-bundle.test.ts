/**
 * The built bundle under Node.js, which is what Studio's released image runs it in: a child opens a Presto connection,
 * reads an array, and is refused a write, all against the coordinator stand-in of this process.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { type PrestoCoordinator, prestoCoordinator, type } from "../helpers/presto-coordinator";

const BOUND_MS = 120_000;

/** What the child runs. It is a text of its own, since a file of this package is typed for Bun and imports its source. */
const CHILD = `
const [port, bundle] = process.argv.slice(2);
const { impl: provider } = (await import(bundle)).default;
const lookup = () => (_host, options, done) =>
  options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
const context = () => ({
  deadline: Date.now() + 30_000,
  signal: AbortSignal.timeout(30_000),
  env: { get: () => undefined },
  socketEgress: { lookup },
});
const policy = { readOnly: false, sendsStatements: false, allowExternalFileAccess: false, refuseWrites: true, managed: false, literalSeedFile: false };
const { handle } = await provider.open({
  ...context(),
  engine: "presto",
  connectionId: "presto-1",
  connection: { host: "localhost", port: Number(port), user: "libredb" },
  egress: { blocksPrivateHosts: false, source: "default" },
  trust: { certificates: [] },
  policy,
});
const run = (statement) => provider.console.execute(handle, { statement, page: { unlimited: true } }, context());
const answer = await run("SELECT n FROM t");
const [result] = answer.results;
const batch = await result.next({ maxRows: 10, maxBytes: 1_048_576, measure: () => 1 });
await result.close();
const refused = await run("DROP TABLE t").then(() => "ran", (error) => error.message);
await provider.close(handle, context());
console.log(JSON.stringify({ batch, refused }));
`;

let presto: PrestoCoordinator;
let scratch = "";

beforeAll(async () => {
  presto = await prestoCoordinator();
  scratch = mkdtempSync(path.join(tmpdir(), "trino-bundle-"));
  await buildPackage({ outdir: scratch, metafile: undefined });
  writeFileSync(path.join(scratch, "child.mjs"), CHILD);
}, BOUND_MS);

afterAll(async () => {
  await presto.close();
  rmSync(scratch, { recursive: true, force: true });
});

test(
  "the bundle opens a Presto connection under Node, reads an array, and refuses a write on a read-only one",
  async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const columns = { n: type("array", type("bigint")) };
    presto.scripts.set("SELECT n FROM t", { columns, pages: [[["[9007199254740993,null]"]]] });
    const bundle = pathToFileURL(path.join(scratch, "dist/index.mjs")).href;
    const args = [node, path.join(scratch, "child.mjs"), String(presto.port), bundle];
    const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const [out, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(errors).toBe("");
    const { batch, refused } = JSON.parse(out) as { batch: unknown; refused: string };
    expect(batch).toMatchObject({ rows: [[["9007199254740993", null]]] });
    expect(refused).toStartWith("Only a statement that begins with SELECT");
    expect(presto.taken().slice(-3)).toEqual(["START TRANSACTION READ ONLY", "SELECT n FROM t", "ROLLBACK"]);
  },
  BOUND_MS,
);
