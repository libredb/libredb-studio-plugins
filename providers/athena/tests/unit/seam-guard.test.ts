/**
 * What keeps every request signed and every statement behind the read-only gate, read from the package's own source: one
 * module sends requests and names the header that says which operation one is, and no module reaches a socket, an HTTP client or
 * another package.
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

  test("one module builds a transport and sends a request, and every request is a POST", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(code("client.ts").match(/\bmethod:.*/g)).toEqual(['method: "POST",']);
  });

  test("one module says which operation a request is, and signs it", () => {
    expect(holding(/x-amz-target/)).toEqual(["client.ts"]);
    expect(holding(/sigV4Signer/)).toEqual(["client.ts"]);
    expect(holding(/AmazonAthena/)).toEqual(["client.ts"]);
  });

  test("one module starts a statement, behind the gate, and no module names an operation that changes something else", () => {
    expect(holding(/StartQueryExecution/)).toEqual(["operations.ts", "statement.ts"]);
    expect(holding(/\brunToEnd\(/)).toEqual(["execute.ts", "statement.ts"]);
    expect(holding(/\brefuseWrite\(/)).toEqual(["execute.ts", "read-only.ts"]);
    const changes = /["'`](?:Create|Delete|Update|Put|Import|Terminate|Tag|Untag|Start(?!QueryExecution))[A-Z]\w*["'`]/;
    expect(holding(changes)).toEqual([]);
  });
});
