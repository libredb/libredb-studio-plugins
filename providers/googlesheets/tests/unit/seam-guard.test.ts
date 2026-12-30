/**
 * What keeps the key and the token on Google's two hosts and every request a read, held in the package's own source:
 * one module sends, one names the hosts and the methods, and the published record takes no other address.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import record from "../../src/index";
import { callContext, openContext, refusalOf } from "../helpers/served";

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
const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));

/** Every specifier a text imports, statically, for its side effects or at run time. */
function specifiers(text: string): string[] {
  const forms = [
    /^(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^import\s*["']([^"']+)["']/gm,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']/g,
  ];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest, the SDK and node:crypto alone", () => {
    const foreign = MODULES.flatMap((module) => specifiers(code(module)).map((each) => [module, each] as const)).filter(
      ([, each]) =>
        !/^\.\/[a-z0-9-]+$/.test(each) &&
        each !== "../libredb-provider.json" &&
        !/^@libredb\/provider-sdk\//.test(each),
    );
    expect(foreign).toEqual([
      ["execute.ts", "node:crypto"],
      ["google-credentials.ts", "node:crypto"],
      ["google-token.ts", "node:crypto"],
    ]);
  });

  test("one module builds a transport and sends, and one names the hosts and the methods", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
    expect(holding(/method: "/)).toEqual(["operations.ts"]);
    expect(holding(/googleapis\.com\/v4|sheets\.googleapis\.com/)).toEqual(["operations.ts"]);
    expect(code("operations.ts").match(/method: "\w+",/g)).toEqual(['method: "GET",', 'method: "POST",']);
  });

  test("the published record is made without another address", () => {
    expect(code("index.ts")).toContain("googleSheetsProviderImpl()");
    expect(holding(/googleSheetsProviderImpl\(/)).toEqual(["index.ts", "provider.ts"]);
    expect(holding(/scheme: "http"/)).toEqual([]);
    expect(holding(/scheme: "https"/)).toEqual(["provider.ts"]);
  });
});

test("the published record asks for Google's two hosts, whatever the connection or the environment says", async () => {
  const asked: string[] = [];
  const egress = {
    lookup(host: string) {
      asked.push(host);
      return ((_name: string, _options: unknown, callback: (error: Error) => void) =>
        callback(new Error("held here"))) as never;
    },
  };
  const connection = { host: "127.0.0.1", tokenOrigin: "http://127.0.0.1", apiOrigin: "http://127.0.0.1" };
  const { impl } = record as unknown as { impl: { open(ctx: unknown): Promise<unknown> } };
  await refusalOf(impl.open({ ...openContext({ connection, egress }), ...callContext({ egress }) }));
  expect(new Set(asked)).toEqual(new Set(["oauth2.googleapis.com", "sheets.googleapis.com"]));
});
