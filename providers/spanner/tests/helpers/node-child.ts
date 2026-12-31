/**
 * The package's built bundle in a Node.js child, as Studio's released image runs it: bounded in memory and in time, so
 * an answer that would grow without end fails the child and not the test process.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";

/** What every program starts with: the record of the bundle, a connection to the emulator at `port`, and the host's contexts. */
const PRELUDE = `
import { lookup } from "node:dns";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const [, , entry, port, given] = process.argv;
const input = given === undefined ? undefined : JSON.parse(given);
const loaded = [];
registerHooks({ load: (url, context, next) => { loaded.push(url); return next(url, context); } });
const wireLoaded = () => loaded.some((url) => /\\/chunks\\/wire-[^/]+\\.mjs$/.test(url));
const { default: record } = await import(pathToFileURL(entry).href);
const context = (ms = 20000) => ({
  deadline: Date.now() + ms, signal: AbortSignal.timeout(ms), env: { get: () => undefined }, socketEgress: { lookup: () => lookup },
});
const policy = { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false };
const open = (engine = "spanner", fields = {}) => record.impl.open({
  ...context(), engine, connectionId: "node", policy,
  connection: { project: "test-project", instance: "test-instance", database: "shop", authMethod: "emulator", host: "127.0.0.1", port: Number(port), ...fields },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
});
const run = async (handle, statement) => {
  const answer = await record.impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  const [result] = answer.results;
  const batch = await result.next({ maxRows: 20000, maxBytes: 1e9, measure: () => 1 });
  await result.close();
  return batch.rows.map((row) => row.map((cell) => typeof cell === "bigint" ? cell + "n" : cell));
};
const print = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
`;

export interface NodeChild {
  /** Runs `program` after the prelude against the server at `port`, with `input` as its own, and answers the one JSON line it printed. */
  run(program: string, port: number, input?: object): Promise<Record<string, unknown>>;
  remove(): void;
}

/** Builds the package into a temporary directory for the children of one test file. */
export async function builtForNode(): Promise<NodeChild> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: production runs the package under Node.js");
  const directory = mkdtempSync(path.join(tmpdir(), "spanner-node-"));
  await buildPackage({ outdir: path.join(directory, "out"), metafile: undefined });
  return {
    async run(program, port, input) {
      const file = path.join(directory, "program.mjs");
      writeFileSync(file, `${PRELUDE}${program}`);
      const child = Bun.spawn(
        [
          node,
          "--max-old-space-size=512",
          file,
          path.join(directory, "out", "dist", "index.mjs"),
          String(port),
          ...(input === undefined ? [] : [JSON.stringify(input)]),
        ],
        { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`node ended with ${child.signalCode ?? `exit ${exitCode}`}: ${stderr}`);
      return JSON.parse(stdout.trim()) as Record<string, unknown>;
    },
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}
