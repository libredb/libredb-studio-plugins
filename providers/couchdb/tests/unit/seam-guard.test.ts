/**
 * What keeps every request behind the write gate, read from the package's own source: one module sends requests, one
 * forms their paths, one asks for the route that writes, and no module reaches a socket, an HTTP client or another
 * package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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

  test("imports its own files, its manifest and the SDK, and nothing of Node's", () => {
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

  test("one module builds a transport and sends a request, to the target of a route alone", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    // A cursor names the request that goes on, and sends none.
    expect(holding(/(?<!\bcursor)\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
  });

  test("one module holds the paths, and one of them alone writes", () => {
    expect(holding(/"\/?_(?:bulk_docs|all_dbs|find|view|session|node)/)).toEqual(["routes.ts"]);
    expect(code("routes.ts").match(/\bwrites: true/g)).toHaveLength(1);
    expect(code("routes.ts")).toMatch(/\bwrite: \{ method: "POST", writes: true, path: "\/_bulk_docs"/);
    expect(code("routes.ts").match(/\bmethod: "(?!GET|POST)/g)).toBeNull();
  });

  test("one module asks for the route that writes, and the run alone calls it, behind the gate", () => {
    expect(holding(/route: "write"/)).toEqual(["writes.ts"]);
    expect(holding(/\bwriteDocuments\(/)).toEqual(["execute.ts", "writes.ts"]);
    const run = code("execute.ts");
    const [gate, sent] = [run.indexOf("refuseWrite(request"), run.indexOf("await send(input, request)")];
    expect(gate).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(gate);
  });

  test("no module names a path that reaches another server, runs code or changes the server's settings", () => {
    expect(holding(/["'`/]_(?:replicate|config|update|show|list|purge|compact|changes|restart|reshard)\b/)).toEqual([]);
  });
});
