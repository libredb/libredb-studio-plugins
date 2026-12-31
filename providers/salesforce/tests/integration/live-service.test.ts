/**
 * The live check's part on Salesforce, run against the scripted server in its place: that each question is asked and
 * told, that it costs what it says, and that no line holds a value of a record, an id, a token or the secret.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { CONSUMER_SECRET, FIELDS } from "../helpers/credentials";
import { fakeSalesforce, type Query } from "../helpers/fake-salesforce";
import { named, orgOf } from "../helpers/org";
import { records } from "../helpers/run";

const PACKAGE = resolve(import.meta.dir, "../..");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Every statement of the checks is answered: with records, with a number, or with an error that repeats it. */
const answering = (): Readonly<Record<string, Query>> =>
  new Proxy({} as Record<string, Query>, {
    get(_target, statement) {
      const text = String(statement);
      if (text.includes("COUNT()")) return { totalSize: 7 };
      if (/Nope|Jane|\/\/|--|\/\*|;|"/.test(text) || text === "SELECT FIELDS(ALL) FROM User") {
        const message = `\n${text}\n   ^\nERROR at Row:1:Column:8\nwrong`;
        return { answer: { status: 400, body: [{ errorCode: "MALFORMED_QUERY", message }] } };
      }
      return { records: records(text.includes("FieldPermissions") ? 450 : 1) };
    },
  });

test("each question is told without what names an org, a person or a record", async () => {
  const node = Bun.which("node");
  if (node === null) throw new Error("The test needs Node.js.");
  const scratch = mkdtempSync(join(tmpdir(), "salesforce-live-service-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const server = await fakeSalesforce({
    ...orgOf([...named(40), "Rule__mdt"]),
    queries: answering(),
    unchanged: () => true,
    interrupt: async ({ statement = "" }) => {
      if (statement.includes("%a%z%")) await Bun.sleep(1_500);
      return undefined;
    },
  });
  cleanups.push(server.close);
  const [bundle, input] = [join(scratch, "provider.mjs"), join(scratch, "input.json")];
  const address = `http://127.0.0.1:${server.port}`;
  const origin = JSON.stringify({ scheme: "http", host: "127.0.0.1", port: server.port });
  await build({
    stdin: {
      contents: `import { salesforceProviderImpl } from "./src/provider";
        export default { impl: salesforceProviderImpl({ origin: ${origin} }) };`,
      resolveDir: PACKAGE,
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    outfile: bundle,
  });
  writeFileSync(input, JSON.stringify({ bundle, address, connection: FIELDS }));
  const child = Bun.spawn([node, join(PACKAGE, "tests/live/service-checks.ts"), input], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [out, err, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ err, exitCode }).toEqual({ err: "", exitCode: 0 });
  expect(out).not.toContain("not answered");
  expect(out).not.toContain("SHOWS IT");
  expect(out).not.toContain("different");
  expect(out).toContain("A composite of 25 descriptions: 200, 25 parts, counted 1,");
  expect(out).toContain("The same list, if it changed since a minute ago: 304, counted 1");
  expect(out).toContain("Pages of 200 of a system object, by the package: rows 200, 200, 50");
  expect(out).toContain("A query that is stopped after a second: it was stopped (true)");
  expect(out).toContain("A token that is none: 401 INVALID_SESSION_ID, counted 1");
  expect(out).toEndWith("done\n");
  for (const hidden of [CONSUMER_SECRET, "a-token-of-this-test", "name 0", "001000000000000", "Jane"]) {
    expect(out).not.toContain(hidden);
  }
  expect(server.calls()).toBeLessThanOrEqual(50);
}, 60_000);
