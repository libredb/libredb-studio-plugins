/**
 * That only the user's own statement runs a query, which AWS bills: of the operations the package may send, one runs a
 * query, one module sends it, and one call of the record reaches that module. The record's every other call is sent
 * against a server that counts them in tests/integration/athena-provider.test.ts.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { OPERATIONS } from "../../src/operations";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const code = (module: string) =>
  readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
const holding = (pattern: RegExp) =>
  readdirSync(ROOT)
    .filter((module) => pattern.test(code(module)))
    .sort();

test("one operation of the table runs a query, and every other one reads or stops", () => {
  const others = OPERATIONS.filter((operation) => !/^(?:Get|List|BatchGet|Stop)[A-Z]/.test(operation));
  expect(others).toEqual(["StartQueryExecution"]);
});

test("the way to it is the record's execute alone", () => {
  expect(holding(/\bfrom "\.\/statement"/)).toEqual(["execute.ts", "runs.ts"]);
  expect(code("runs.ts")).toMatch(/import type \{ Ending \} from "\.\/statement"/);
  expect(holding(/\bfrom "\.\/execute"/)).toEqual(["provider.ts"]);
  expect(code("provider.ts").match(/\brunStatement\(/g)).toHaveLength(1);
  expect(code("execute.ts").match(/\brunToEnd\(/g)).toHaveLength(1);
});
