/**
 * What keeps the package read only, read from its own source: one module sends requests, it sends GET alone, and no
 * module reaches a socket, an HTTP client or another package.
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
    expect(MODULES).toContain("routes.ts");
    expect(MODULES.length).toBeGreaterThan(10);
  });

  test("imports its own files, its manifest and the SDK, and nothing else", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z-]+$/.test(each) && each !== "../libredb-provider.json" && !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap(foreign)).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, and every request is a GET", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\bmethod:/)).toEqual(["client.ts"]);
    expect(code("client.ts").match(/\bmethod:.*/g)).toEqual(['method: "GET",']);
    expect(holding(/["'`](?:POST|PUT|PATCH|DELETE)["'`]/)).toEqual([]);
  });

  test("one module builds a request's path, and no other names the API's", () => {
    expect(holding(/\/api\/v3\//)).toEqual(["routes.ts"]);
    expect(holding(/requestTarget\(/)).toEqual(["client.ts", "routes.ts"]);
  });
});
