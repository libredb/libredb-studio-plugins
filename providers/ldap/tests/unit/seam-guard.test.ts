/**
 * The package's structural rules, read from its source: one module opens sockets and writes to them, one holds the
 * requests that may be sent, and a value of a closed attribute passes one module alone.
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
  expect(MODULES).toContain("connection.ts");
  expect(MODULES.length).toBeGreaterThan(30);
});

test("only connection.ts opens a socket and writes to it", () => {
  expect(holding(/from "(?:node:)?(?:net|tls)"/)).toEqual(["connection.ts"]);
  expect(holding(/from "(?:node:)?(?:https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
  expect(holding(/[sS]ocket\.(?:write|end)\(/)).toEqual(["connection.ts"]);
  expect(holding(/\bcreate(?:Byte|Text)Transport\b/)).toEqual([]);
});

// Security: nothing but the table of requests makes one, and nothing but the connection sends one.
test("a request is made by the table alone, and sent by the connection alone", () => {
  expect(holding(/\bLDAP_REQUESTS\b/)).toEqual(["connection.ts", "requests.ts"]);
  expect(holding(/\bmessage\(/)).toEqual(["connection.ts", "requests.ts"]);
  expect(holding(/\bopenConnection\(/)).toEqual(["client.ts", "connection.ts"]);
  expect(holding(/\.bind(?:External)?\(/)).toEqual(["connection.ts"]);
});

// Security: the bytes of an entry are read in one place, which lets go of what is closed.
test("an entry is read by messages.ts alone, for the connection alone", () => {
  expect(holding(/\breadMessage\(/)).toEqual(["connection.ts", "messages.ts"]);
  expect(holding(/\belements\(/)).toEqual(["ber.ts", "dn.ts", "messages.ts"]);
});
