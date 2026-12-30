/** Programs run by Node.js, as Studio's released image runs the package: the source bundled, each child bounded. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { fields } from "./credentials";

const PACKAGE = path.resolve(import.meta.dir, "../..");

export interface NodeChild {
  readonly directory: string;
  /**
   * Runs `program`, in which `impl(replacements)` makes the record, with a heap of `heapMib`, and answers what it
   * printed as JSON.
   */
  run(program: string, env?: Readonly<Record<string, string>>, heapMib?: number): Promise<unknown>;
  remove(): void;
}

/** What the host hands an open and a call, and a way to read a result to its end. */
const PRELUDE = `
import { lookup } from "node:dns";
const loopback = { lookup: () => (name, options, callback) =>
  options.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4) };
const call = () => ({ deadline: Date.now() + 50000, signal: AbortSignal.timeout(50000), env: { get: () => undefined }, socketEgress: loopback });
const opening = () => ({
  ...call(), engine: "googlesheets", connectionId: "child", connection: ${JSON.stringify(fields())},
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const said = (work) => work.then(() => "answered", ({ message }) => message);
`;

export async function nodeChild(): Promise<NodeChild> {
  const directory = mkdtempSync(path.join(tmpdir(), "googlesheets-node-"));
  await build({
    absWorkingDir: PACKAGE,
    entryPoints: ["src/provider.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: path.join(directory, "provider.mjs"),
  });
  const source = JSON.stringify(pathToFileURL(path.join(directory, "provider.mjs")).href);
  return {
    directory,
    async run(program, env = {}, heapMib = 256) {
      const node = Bun.which("node");
      if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
      const file = path.join(directory, `${crypto.randomUUID()}.mjs`);
      writeFileSync(file, `import { googleSheetsProviderImpl as impl } from ${source};${PRELUDE}${program}`);
      const child = Bun.spawn([node, `--max-old-space-size=${heapMib}`, file], {
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`the child ended with ${exitCode}: ${stderr.slice(0, 2_000)}`);
      return JSON.parse(stdout) as unknown;
    },
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}
