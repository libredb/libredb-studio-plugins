/**
 * What keeps every request behind the table of routes, read from the package's own source: one module sends requests,
 * one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FHIR_ROUTES, TOKEN_ROUTE } from "../../src/routes";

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

  test("one module builds a transport and sends a request, by its route", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
    // A row says what made a version of a record, which its entry names by the method.
    expect(holding(/["'`](?:PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual(["rows.ts"]);
    // The transport is built with the one method that is no GET, and the tables name where it goes.
    expect(holding(/["'`]POST["'`]/)).toEqual(["client.ts", "routes.ts", "rows.ts"]);
  });

  test("the tables hold reads alone: one search and one request for a token are the only POST", () => {
    const posts = Object.entries(FHIR_ROUTES).filter(([, { method }]) => method === "POST");
    expect(posts.map(([name, { path: each }]) => [name, each])).toEqual([["search", "/{kind}/_search"]]);
    expect(Object.values(FHIR_ROUTES).every(({ method }) => method === "GET" || method === "POST")).toBe(true);
    expect(TOKEN_ROUTE).toEqual({ method: "POST" });
    expect(holding(/["'`]\/(?:metadata|_search|_history|\{kind\})/)).toEqual(["routes.ts"]);
  });

  test("what a server states of where tokens are given is not read", () => {
    expect(holding(/well-known|smart-configuration|oauth-uris/)).toEqual([]);
  });
});
