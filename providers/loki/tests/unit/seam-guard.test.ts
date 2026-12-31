/**
 * What keeps every request behind the table of routes, read from the package's own source: one module sends requests,
 * one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { LOKI_ROUTES } from "../../src/routes";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** A module's text without its comments, so prose that names a rule is never read as code. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

/** Every module a text imports, statically or not. */
function specifiers(text: string): string[] {
  const forms = [/\bfrom\s+["']([^"']+)["']/g, /\bimport\s+["']([^"']+)["']/g, /\bimport\(\s*["']([^"']+)["']/g];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

function holding(pattern: RegExp): string[] {
  return MODULES.filter((module) => pattern.test(code(module)));
}

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("routes.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest, the SDK and the digest of a line alone", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([
      ["cursor.ts", "node:crypto"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, by its route and with GET alone", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
    expect(holding(/["'`](?:POST|PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual([]);
    expect([...code("client.ts").matchAll(/method: (.*),/g)].map((match) => match[1])).toEqual(['"GET"']);
  });

  test("one module names the server's API", () => {
    // connection-options.ts and refusals.ts say it to a user, and take it from there.
    expect(holding(/\/loki\/api/)).toEqual(["routes.ts"]);
  });

  test("no module names an address that writes, deletes, streams or shows the process", () => {
    const words = "push|delete|rules|flush|otlp|ingester|config|metrics|tail";
    // `./metrics` is a module of the package, and an address is a text that begins or goes on with a slash.
    expect(holding(new RegExp(`(?<!\\.)/(?:${words})\\b`))).toEqual([]);
    const paths = Object.values(LOKI_ROUTES).map(({ path: each }) => each);
    expect(paths.filter((each) => new RegExp(`\\b(?:${words})\\b`).test(each))).toEqual([]);
    expect(holding(new RegExp(`path: "[^"]*\\b(?:${words})\\b`))).toEqual([]);
  });
});
