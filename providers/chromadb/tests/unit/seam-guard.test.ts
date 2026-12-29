/**
 * What keeps every request behind the write gate, read from the package's own source: one module sends requests, one
 * forms their paths, one asks for the routes that write, and no module reaches a socket, an HTTP client or another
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
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "routes.ts"]);
  });

  test("one module holds the paths, and four of them write", () => {
    expect(holding(/["'`]\/(?:api|get|query|count|add|update|upsert|delete|collections|databases)\b/)).toEqual([
      "routes.ts",
    ]);
    expect(code("routes.ts").match(/\bwrites: true/g)).toHaveLength(4);
    expect(code("routes.ts").match(/\bmethod: "(?!GET|POST)/g)).toBeNull();
  });

  test("one module asks for a route that writes, and the run alone calls it, behind the gate", () => {
    expect(holding(/route: "(?:add|update|upsert|delete)"/)).toEqual([]);
    // The one route that is not a text of its own is the operation's, past the gate.
    expect(holding(/\broute: (?!RouteName\b|")/)).toEqual(["writes.ts"]);
    expect(holding(/\bwriteRecords\(/)).toEqual(["execute.ts", "writes.ts"]);
    const run = code("execute.ts");
    const [gate, sent] = [run.indexOf("refuseWrite(request"), run.indexOf("await answerOf(input, request)")];
    expect(gate).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(gate);
  });

  test("no module names a path that removes everything, makes a collection or starts work on the server", () => {
    expect(holding(/(?<!\.)["'`/](?:reset|fork|fork_count|functions|search|attach|detach|compact|rebuild)\b/)).toEqual(
      [],
    );
  });
});
