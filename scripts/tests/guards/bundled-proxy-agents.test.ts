/**
 * The root package.json pins `http-proxy-agent` and `https-proxy-agent` although nothing here imports them. The SQL
 * Server package bundles them through its Azure identity library, and the release's signing package wants a newer major
 * of both. Left to itself the install puts the newer one at the top of node_modules and two copies of `agent-base`
 * under the older two, and the package's bundle then holds that code and its notice twice. The pins keep the older
 * ones at the top, where they share one copy, so a development dependency changes no published file.
 */
import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

test("the proxy agents the SQL Server package bundles share one agent-base", () => {
  // Each step resolves as the bundler does, from the package that asks.
  const reach = (...names: readonly string[]): string =>
    names.reduce((from, name) => createRequire(from).resolve(name), path.join(REPOSITORY_ROOT, "providers/mssql/"));
  const identity = ["@azure/identity", "@azure/core-rest-pipeline", "@typespec/ts-http-runtime"];

  expect(reach(...identity, "http-proxy-agent", "agent-base")).toBe(
    reach(...identity, "https-proxy-agent", "agent-base"),
  );
});
