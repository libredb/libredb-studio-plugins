/**
 * What keeps every request behind the table of requests, read from the package's own source: one module sends requests,
 * one names an MBean or an operation, and no module reaches a socket, an HTTP client or another package.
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
    expect(MODULES).toContain("requests.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest, and the SDK alone, and for a refused password two of Node's own", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.{1,2}\/(?:[a-z]+\/)?[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([
      ["refused-sign-ins.ts", "node:crypto"],
      ["refused-sign-ins.ts", "node:util"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, with one method to one address", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(\{/)).toEqual(["client.ts"]);
    expect(holding(/["'`](?:GET|POST|PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual(["client.ts"]);
    expect(holding(/\bendpointUrl\(/)).toEqual(["client.ts"]);
    expect(code("client.ts").match(/\bendpointUrl\(/g)).toHaveLength(1);
  });

  test("one module makes what the client takes, and names what a broker is asked", () => {
    expect(holding(/\bBUILT\b/)).toEqual(["requests.ts"]);
    expect(holding(/java\.lang\.String|\w\(int,int/)).toEqual(["requests.ts"]);
    expect(holding(/\btype: ["'`](?:read|exec|write|search|notification)["'`]/)).toEqual(["requests.ts"]);
    // open.ts reads the name of a broker out of an answer and writes it anew.
    expect(holding(/org\.apache\.activemq/)).toEqual(["open.ts", "requests.ts"]);
    expect(holding(/maxCollectionSize|destinationName=|component=/)).toEqual(["requests.ts"]);
  });

  test("no module names an operation that changes anything", () => {
    const words =
      "purge|removeM|moveM|copyM|retryM|sendM|sendText|pause\\(|resume\\(|destroy|expireM|changeM|resetStat|stop\\(|restart";
    expect(holding(new RegExp(words))).toEqual(["command.ts"]);
    // The reader of commands knows some of these words to turn them away.
    expect(code("command.ts").match(new RegExp(words, "g"))).toEqual(["purge"]);
  });
});
