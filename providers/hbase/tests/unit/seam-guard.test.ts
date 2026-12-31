/**
 * What keeps every request behind the table of requests and the write gate, read from the package's own source: one
 * module sends requests, one names a path, one writes the filter language, and no module reaches a socket, an HTTP
 * client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { HBASE_REQUESTS } from "../../src/requests";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** A module's text without its comments, so prose that names a rule is never read as code. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*(?!`)[\s\S]*?\*\//g, "")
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

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("requests.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest, the SDK and what reads bytes alone", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([
      ["bytes.ts", "node:buffer"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, by its name alone", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "requests.ts"]);
  });

  test("one module names the server's paths and methods, and one asks for a write", () => {
    expect(holding(/["'`]\/(?:version|status|namespaces)\b|\/(?:schema|regions)`|batchsize|b64url/)).toEqual([
      "requests.ts",
    ]);
    expect(holding(/"(?:GET|POST|DELETE)"/)).toEqual(["requests.ts"]);
    const writing = Object.entries(HBASE_REQUESTS).flatMap(([name, { writes }]) => (writes ? [name] : []));
    expect(writing).toEqual(["put", "delete"]);
    expect(holding(/\bname: "(?:put|delete)",\s*table,/)).toEqual(["writes.ts"]);
    expect(holding(/\bawait write\(/)).toEqual(["execute.ts"]);
  });

  test("one module writes the filter language", () => {
    expect(holding(/Filter\b[^\n]*"[<>=]|"[A-Z][A-Za-z]+Filter"|binary:/)).toEqual(["filters.ts"]);
  });

  test("no module names a scanner, a change of a schema or a write under a condition", () => {
    expect(holding(/scanner["'`/]/)).toEqual([]);
    expect(holding(/"(?:PUT|PATCH)"/)).toEqual([]);
    expect(holding(/["'`]check["'`]|check=/)).toEqual([]);
  });
});
