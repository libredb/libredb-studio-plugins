/**
 * What keeps every request behind the table of requests, and every table behind its reader, read from the package's own
 * source: one module sends requests to the catalog and one asks for a token, one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ICEBERG_REQUESTS } from "../../src/requests";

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
      ["refused-sign-ins.ts", "node:crypto"],
      ["refused-sign-ins.ts", "node:util"],
      ["sigv4.ts", "node:crypto"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module sends a request to the catalog, by its name alone, and one asks for a token", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual([
      "client.ts",
      "sign-in.ts",
    ]);
    expect(holding(/\.request\(/)).toEqual(["client.ts", "sign-in.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "requests.ts"]);
  });

  test("one module names the catalog's paths, and every one of them is read", () => {
    expect(holding(/\/v1\/(?!oauth\/tokens)|"namespaces"\s*,\s*encoded/)).toEqual(["catalog-config.ts", "requests.ts"]);
    expect(holding(/\/v1\/oauth\/tokens/)).toEqual(["connection-options.ts"]);
    expect(Object.values(ICEBERG_REQUESTS).map(({ method }) => method)).toEqual(Array(7).fill("GET"));
    expect(holding(/"POST"/)).toEqual(["sign-in.ts"]);
    expect(holding(/"(?:PUT|PATCH|DELETE|HEAD)"/)).toEqual([]);
  });

  test("one module reads the body of a table, a view and a namespace, and no other names a storage key", () => {
    expect(holding(/storage-credentials/)).toEqual(["answers.ts"]);
    expect(holding(/\bbringsKeys\(/)).toEqual(["answers.ts", "cautions.ts"]);
    expect(holding(/x-iceberg-access-delegation/i)).toEqual([]);
  });
});
