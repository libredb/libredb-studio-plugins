/**
 * The built bundle in a Node.js child, bounded in memory and time, which calls the record's own implementation as
 * Studio's host does and prints what it saw as one JSON line.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";

const PROGRAM = `
import { lookup } from "node:dns";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const [, , entry] = process.argv;
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { opening, requests, tenant } = JSON.parse(input);
const loaded = [];
registerHooks({ load: (url, context, nextLoad) => { loaded.push(url); return nextLoad(url, context); } });
const wireLoaded = () => loaded.some((url) => /\\/chunks\\/wire-[^/]+\\.mjs$/.test(url));
// A URL, not the path: on Windows an absolute path is not an import specifier.
const { default: record } = await import(pathToFileURL(entry).href);
const afterImport = wireLoaded();
const context = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined }, socketEgress: { lookup: () => lookup } });
const { handle } = await record.impl.open({
  ...context(), engine: "chirpstack", connectionId: "node-child", ...opening,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const afterOpen = wireLoaded();
const shown = [];
if (tenant !== undefined) {
  const { health, monitoring, objects } = record.impl;
  shown.push(await health(handle, context()), await monitoring.panel(handle, { panel: "overview" }, context()));
  const { containers } = await objects.tree(handle, { action: "containers", parent: [tenant] }, context());
  for (const { path, kinds } of [{ path: [tenant], kinds: ["gateway", "device_profile"] }, ...containers])
    for (const kind of kinds) {
      const listed = await objects.tree(handle, { action: "list", container: path, kind }, context());
      for (const object of listed.objects) shown.push(object, await objects.source(handle, { path: object.path, kind }, context()));
    }
}
const tables = [];
for (const request of requests) {
  const answer = await record.impl.console.execute(handle, { statement: JSON.stringify(request), page: { unlimited: true } }, context());
  const [result] = answer.results;
  const { rows } = await result.next({ maxRows: 100000, maxBytes: 100000000, measure: () => 1 });
  tables.push(rows.map((row) => Object.fromEntries(result.columns.map(({ name }, index) => [name, row[index]]))));
}
await record.impl.close(handle, context());
process.stdout.write(JSON.stringify({ bun: process.versions.bun ?? null, afterImport, afterOpen, shown, tables }) + "\\n");
`;

export interface NodeAnswer {
  /** The child's Bun version, null under Node.js. */
  readonly bun: string | null;
  /** Whether the driver's chunk was loaded once the entry was imported, and once a session was open. */
  readonly afterImport: boolean;
  readonly afterOpen: boolean;
  /** Health, the overview, and every object of `tenant` with its source; empty when none was named. */
  readonly shown: readonly unknown[];
  /** Each request's rows by column. */
  readonly tables: readonly (readonly Readonly<Record<string, unknown>>[])[];
}

/**
 * Browses `tenant` when one is named, then runs `requests`, over the bundle built into `outdir`; the opening reaches the
 * child on standard input alone.
 */
export async function readUnderNode(
  outdir: string,
  opening: { readonly connection: ConnectionFieldValues; readonly tls?: TlsSettings },
  requests: readonly object[],
  tenant?: string,
): Promise<NodeAnswer> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: production runs the package under Node.js");
  const program = path.join(outdir, "program.mjs");
  writeFileSync(program, PROGRAM);
  const child = Bun.spawn([node, "--max-old-space-size=256", program, path.join(outdir, "dist", "index.mjs")], {
    stdin: new Blob([JSON.stringify({ opening, requests, tenant })]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`node ended with ${child.signalCode ?? exitCode}: ${stderr}`);
  return JSON.parse(stdout) as NodeAnswer;
}
