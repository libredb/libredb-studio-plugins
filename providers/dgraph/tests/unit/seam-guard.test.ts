/**
 * What keeps every request behind the table of routes, read from the package's own source: one module sends requests,
 * one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DGRAPH_ROUTES } from "../../src/routes";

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

  test("imports its own files, its manifest and the SDK alone", () => {
    const foreign = MODULES.flatMap((module) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      ),
    );
    expect(foreign).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, by its route", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
    expect(holding(/["'`](?:GET|POST)["'`]/)).toEqual(["routes.ts"]);
    expect(holding(/["'`](?:PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual([]);
  });

  test("one module names an address of the server, and none that writes", () => {
    for (const { path: each } of Object.values(DGRAPH_ROUTES)) {
      expect(holding(new RegExp(`"${each}"`))).toEqual(["routes.ts"]);
    }
    expect(holding(/["'`]\/(?:mutate|alter|commit|graphql|admin\/)/)).toEqual([]);
    // The one text that is sent to /admin signs in, and no other module writes one.
    expect(holding(/\bmutation\b/)).toEqual(["routes.ts"]);
    expect(code("routes.ts").match(/\bmutation\b/g)).toHaveLength(1);
  });

  test("a query goes to the address that only reads, and asks for nothing else", () => {
    expect(DGRAPH_ROUTES.query.params).toEqual({ ro: "true" });
    expect(Object.values(DGRAPH_ROUTES).filter((route) => "params" in route)).toHaveLength(1);
  });
});
