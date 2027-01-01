/**
 * What keeps every request behind the table of routes, read from the package's own source: one module sends requests,
 * one names a path, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { TYPESENSE_ROUTES } from "../../src/routes";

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

  test("imports its own files, its manifest, the SDK and the digest of a document alone", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([
      ["follow.ts", "node:crypto"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, by its route", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
    expect(holding(/["'`](?:GET|PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual(["routes.ts"]);
    expect(holding(/["'`](?:PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual([]);
    expect(holding(/["'`]POST["'`]/)).toEqual(["routes.ts"]);
  });

  test("one module names an address of the server", () => {
    const paths = Object.values(TYPESENSE_ROUTES).map(({ path: each }) => each.replace("{name}", ""));
    expect(paths.length).toBeGreaterThan(10);
    for (const each of new Set(paths)) {
      expect(MODULES.filter((module) => code(module).includes(`"${each}"`))).toEqual(
        each.startsWith("/collections/") ? [] : ["routes.ts"],
      );
    }
    expect(holding(/["'`]\/(?:collections|multi_search|keys|debug|operations)\b/)).toEqual(["routes.ts"]);
  });

  test("no address writes, moves data, asks a model or works on the server itself", () => {
    const words =
      "documents|import|export|operations|config|snapshot|vote|cache|conversations|models|nl_search_models|events|limits|stemming|proxy";
    expect(
      Object.values(TYPESENSE_ROUTES).filter(({ path: each }) => new RegExp(`\\b(?:${words})\\b`).test(each)),
    ).toEqual([]);
    expect(holding(new RegExp(`["'\`]/(?:${words})\\b`))).toEqual([]);
  });

  test("a search goes to one collection that is named, with no text for another service", () => {
    expect(holding(/remote_embedding_num_tries/)).toEqual([
      "connection-options.ts",
      "opening.ts",
      "refusals.ts",
      "search.ts",
    ]);
    for (const file of ["opening.ts", "search.ts"]) {
      expect(code(file)).toContain("remote_embedding_num_tries: 0");
      expect(code(file)).toContain("enable_analytics: false");
    }
  });
});
