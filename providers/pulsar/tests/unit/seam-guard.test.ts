/**
 * The package's structural rules, read from its source: one module sends requests, over a transport that cannot write,
 * the paths are written in one table, and one module makes the proof that a topic may be opened.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..", "..", "src");

const MODULES = readdirSync(ROOT, { recursive: true, encoding: "utf8" })
  .map((name) => name.split(path.sep).join("/"))
  .filter((name) => name.endsWith(".ts"));

/** The source of a module without its comments, so that words in one are no use of what they name. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module))).toSorted();

test("the walk sees the package", () => {
  expect(MODULES).toContain("client.ts");
  expect(MODULES.length).toBeGreaterThan(25);
});

test("only client.ts sends a request, over the SDK's transport and nothing else", () => {
  expect(holding(/\bcreate(?:Byte|Text)Transport\b/)).toEqual(["client.ts"]);
  expect(holding(/from "(?:node:)?(?:net|tls|https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
  expect(holding(/\bcreateClient\(/)).toEqual(["client.ts", "provider.ts"]);
});

test("no transport is built with a method that writes", () => {
  expect(holding(/writeMethods|"(?:POST|PUT|PATCH|DELETE)"/)).toEqual([]);
});

test("the paths of the admin API are written in the table alone", () => {
  expect(holding(/\/admin\/v2|persistent\/\{|messageid|internalStats/)).toEqual(["requests.ts"]);
});

test("the proof that a topic may be opened is made in one module, and asked for by the client", () => {
  expect(holding(/\bopeningOf\(|\[PROVES\]/)).toEqual(["opening.ts"]);
  expect(holding(/\bas (?:unknown as )?Opening\b/)).toEqual([]);
  expect(holding(/\bmayOpen\(/)).toEqual(["client.ts", "opening.ts"]);
  expect(holding(/\bopeningFor\(reader,/)).toEqual(["execute.ts"]);
});

test("a server's reason is read by the module that knows what it stands for", () => {
  expect(holding(/\breasonOf\(/)).toEqual(["client.ts", "refusals.ts"]);
});
