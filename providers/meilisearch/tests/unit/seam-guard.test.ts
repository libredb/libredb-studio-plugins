/**
 * What keeps every request behind the table of routes and the write gate, read from the package's own source: one
 * module sends requests, one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MEILISEARCH_ROUTES } from "../../src/routes";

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

  test("one module builds a transport and sends a request, by its route alone", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
  });

  test("one module names the server's paths, and two routes that write are asked for in one module each", () => {
    expect(holding(/["'`]\/(?:indexes|documents|search|tasks|stats|version)\b/)).toEqual(["routes.ts"]);
    expect(Object.entries(MEILISEARCH_ROUTES).flatMap(([name, route]) => ("writes" in route ? [name] : []))).toEqual([
      "add",
      "update",
      "deleteIds",
      "deleteFilter",
      "cancelTask",
    ]);
    expect(holding(/route: (?:"deleteIds"|"deleteFilter"|request\.operation)/)).toEqual(["writes.ts"]);
    expect(holding(/route: "cancelTask"/)).toEqual(["stop.ts"]);
    expect(holding(/\bstopTask\(/)).toEqual(["stop.ts", "writes.ts"]);
    expect(holding(/\bwriteDocuments\(/)).toEqual(["execute.ts", "writes.ts"]);
  });

  test("no module names a path that changes a setting, a key or an index", () => {
    expect(
      holding(/\/(?:keys|dumps|snapshots|webhooks|network|chats|export|swap-indexes|experimental-features)\b/),
    ).toEqual([]);
    expect(holding(/"(?:PATCH|DELETE)"/)).toEqual([]);
  });
});
