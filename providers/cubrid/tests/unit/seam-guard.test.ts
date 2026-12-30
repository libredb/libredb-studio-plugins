/**
 * The package's structural rules, read from its source: one module opens sockets, the password is read where the
 * sign-in is made, one place cleans a server's words, and a user's statement goes out behind the read-only gate alone.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..", "..", "src");

const MODULES = readdirSync(ROOT, { recursive: true, encoding: "utf8" })
  .map((name) => name.split(path.sep).join("/"))
  .filter((name) => name.endsWith(".ts"))
  .toSorted();

/** The source of a module without its comments, so that words in one are no use of what they name. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));

test("the walk sees the package", () => {
  expect(MODULES).toContain("codec.ts");
  expect(MODULES.length).toBeGreaterThan(20);
});

test("only dial.ts opens a socket, and through the egress service of the call", () => {
  expect(holding(/from "(?:node:)?(?:net|tls)"/)).toEqual(["dial.ts"]);
  expect(holding(/from "(?:node:)?(?:https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
  expect(holding(/\bconnect\(/)).toEqual(["dial.ts"]);
});

test("the password is read where the sign-in is made, and nowhere else", () => {
  const reading = MODULES.filter((module) => /\bpassword\b/.test(code(module).replaceAll(/"[^"\n]*"/g, '""')));
  expect(reading).toEqual(["connection-options.ts", "session.ts"]);
});

test("a server's words are cleaned by the modules that show them", () => {
  expect(holding(/\bserverText\(/)).toEqual(["plan.ts", "server-failure.ts", "server-text.ts"]);
});

test("a user's statement is run or planned, and both are behind the gate of provider.ts", () => {
  expect(holding(/\bnew Run\(/)).toEqual(["provider.ts"]);
  expect(holding(/\bexplain\(/)).toEqual(["plan.ts", "provider.ts"]);
  // statement.ts asks it only whether a statement can have left something on its connection.
  expect(holding(/\brefuseWrite\(/)).toEqual(["provider.ts", "read-only.ts", "statement.ts"]);
  const execute = code("provider.ts").split("async function execute(")[1] ?? "";
  const places = ["encodeStatement(", "refuseWrite(", "explain(", "run("].map((call) => execute.indexOf(call));
  expect(places.every((at) => at > 0)).toBe(true);
  expect(places).toEqual(places.toSorted((one, other) => one - other));
});
