/**
 * What keeps the token on the org's own My Domain and every query behind the gate, read from the package's
 * own source: one module sends requests, one sends a query, and no module reaches a socket, an HTTP client or
 * another package.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** A module's text without its comments, so prose that names a rule is never read as code. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

/** Every specifier a text imports, statically, for its side effects or at run time. */
function specifiers(text: string): string[] {
  const forms = [
    /^(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^import\s*["']([^"']+)["']/gm,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']/g,
  ];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

function holding(pattern: RegExp): string[] {
  return MODULES.filter((module) => pattern.test(code(module)));
}

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("operations.ts");
    expect(MODULES.length).toBeGreaterThan(10);
  });

  test("imports its own files, its manifest and the SDK alone", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(holding(/"POST"/)).toEqual(["operations.ts"]);
  });

  test("the published record takes no other address in the place of the one a connection names", () => {
    expect(code("index.ts")).toContain("salesforceProviderImpl()");
    expect(holding(/salesforceProviderImpl\(/)).toEqual(["index.ts", "provider.ts"]);
    expect(holding(/\borigin: (?!"rendered")/)).toEqual(["connection-options.ts"]);
    expect(holding(/\bscheme:|httpOrigin\(/)).toEqual(["connection-options.ts"]);
    expect(holding(/instance_url|attributes\.url/)).toEqual([]);
  });

  test("one module sends a query, and only behind the gate", () => {
    expect(holding(/operation: "(?:query|more)", (?:statement|locator),/)).toEqual(["pages.ts"]);
    expect(holding(/\bpagedRead\(/)).toEqual(["execute.ts", "pages.ts"]);
    expect(holding(/\breadStatement\(/)).toEqual(["execute.ts", "gate.ts"]);
    expect(holding(/\brunStatement\(/)).toEqual(["execute.ts", "provider.ts"]);
    const run = code("execute.ts");
    expect(run.indexOf("readStatement(")).toBeLessThan(run.indexOf("pagedRead({"));
  });
});

test("the built bundle reaches no address but a My Domain, whatever its surroundings say", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "salesforce-seam-"));
  try {
    await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const program = `
const { default: record } = await import(${JSON.stringify(Bun.pathToFileURL(path.join(scratch, "out/dist/index.mjs")).href)});
const asked = [];
const socketEgress = { lookup: (host) => { asked.push(host); throw new Error("no lookup"); } };
const origin = { scheme: "http", host: "127.0.0.1", port: 1 };
for (const host of ["127.0.0.1", "example.org", "example.my.salesforce.com"]) {
  const connection = { host, user: "a-key", password: "a-secret", origin, instance_url: "http://127.0.0.1:1" };
  const call = { deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000), env: { get: () => "http://127.0.0.1:1" }, socketEgress };
  await record.impl.open({ ...call, origin, connection, policy: {} }, { origin }).catch(() => undefined);
}
console.log(JSON.stringify(asked));`;
    const run = Bun.spawnSync([node, "--input-type=module", "-e", program], {
      env: { ...process.env, SALESFORCE_ORIGIN: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
      stderr: "inherit",
    });
    expect(run.stdout.toString().trim()).toBe('["example.my.salesforce.com"]');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
