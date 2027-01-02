/**
 * What keeps every statement behind the gate and every cancel to its own run, read from the package's own source: one
 * module sends requests, one sends a text of the user, one writes a KILL, and no module reaches a socket, an HTTP client
 * or another package.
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
    .replaceAll(/\/\*\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

/** Every module a text imports, statically or not. */
function specifiers(text: string): string[] {
  const forms = [/\bfrom\s+["']([^"']+)["']/g, /\bimport\s+["']([^"']+)["']/g, /\bimport\(\s*["']([^"']+)["']/g];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("read-only.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest and the SDK alone, and random bytes for a mark", () => {
    const foreign = MODULES.flatMap((module) =>
      specifiers(code(module))
        .filter(
          (each) =>
            !/^\.\/[a-z0-9-]+$/.test(each) &&
            each !== "../libredb-provider.json" &&
            !/^@libredb\/provider-sdk\//.test(each),
        )
        .map((each) => [module, each]),
    );
    expect(foreign).toEqual([["mark.ts", "node:crypto"]]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(holding(/\bmethod:/)).toEqual(["client.ts"]);
  });

  test("the user's text goes out from one place, behind the gate", () => {
    expect(holding(/\bsendForParts\(/)).toEqual(["client.ts", "execute.ts"]);
    expect(holding(/\brefuseWrite\(/)).toEqual(["execute.ts", "read-only.ts"]);
    expect(code("execute.ts").match(/\bsendForParts\(/g)).toHaveLength(1);
    expect(code("execute.ts").match(/\bnew Run\(/g)).toHaveLength(1);
    // Nothing but what the gate passed is a request of a run.
    expect(code("execute.ts").match(/\brequest: \{ sql:/g)).toHaveLength(1);
  });

  test("a KILL is written in one place, which alone sends what ends a statement", () => {
    expect(holding(/\bKILL '/)).toEqual(["stop.ts"]);
    expect(holding(/\bsendStop\(/)).toEqual(["client.ts", "stop.ts"]);
  });
});
