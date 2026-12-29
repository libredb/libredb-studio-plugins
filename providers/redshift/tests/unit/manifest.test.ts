/**
 * The package's manifest, libredb-provider.json, read as the SDK's validator reads it, and what Studio's own readers
 * make of its grammar: how a script is cut and which word of a statement counts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compileManifestValidator, type GrammarFacts, refusalSentence } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readOperativeKeyword, splitStatements } from "@libredb/provider-sdk/sql";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";

const [engine] = manifestJson.engines;
if (engine === undefined) throw new Error("the manifest declares no engine");
const grammar = grammarFromFacts(engine.sqlText.grammar as unknown as GrammarFacts);

describe("the manifest", () => {
  test("validates with the SDK's validator for the engine redshift, and is the record's", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict.admitted ? [] : verdict.refusals.map(refusalSentence)).toEqual([]);
    expect(manifestJson.engines.map(({ id }) => id)).toEqual(["redshift"]);
    expect(record.manifest).toEqual(manifestJson as unknown as typeof record.manifest);
  });

  test("exposes nothing to agents or MCP, and writes through the gate alone", () => {
    expect(engine.mcp).toEqual({ metadataReadChangesState: false, agentCredentialRequired: false });
    const gated = { reach: "gated", gate: { module: "src/read-only.ts", symbol: "refuseWrite" } };
    expect(engine.safeguards.writePaths).toEqual({
      editor: gated,
      objectEdit: { reach: "absent" },
      maintenance: { reach: "absent" },
      transaction: { reach: "absent" },
    });
  });
});

describe("a script", () => {
  const pieces = (text: string) => splitStatements(text, grammar).map(({ sql }) => sql);

  test("is cut at its semicolons, and the body of a procedure stays whole", () => {
    const whole = [
      "SELECT ';' FROM t",
      "CREATE OR REPLACE PROCEDURE p(a int) AS $$ BEGIN DELETE FROM t; END; $$ LANGUAGE plpgsql",
      "CREATE TEMP TABLE #t (a int)",
      "SELECT s.a[0].b FROM t s",
    ];
    expect(pieces(whole.join(";\n"))).toEqual(whole);
  });

  test("has the word it is asked about behind a comment, one that looks like a hint too", () => {
    const wordOf = (text: string) => readOperativeKeyword(text, grammar)?.keyword;
    expect(wordOf("/*+ x */ DELETE FROM t")).toBe("DELETE");
    expect(wordOf("-- x\nUNLOAD ('SELECT 1') TO 's3://b/x'")).toBe("UNLOAD");
  });
});

test("the host rule of the dialog refuses what the package refuses", () => {
  const source = engine.connection.fieldRules.find(({ field }) => field === "host")?.format?.pattern.source ?? "";
  const rule = new RegExp(source, "u");
  const refused = ["a.b:5439/dev", "a.b:5439", "a.b/dev", "jdbc:redshift://a.b", "[::1]:5439"];
  expect(refused.filter((host) => rule.test(host))).toEqual([]);
  expect(["a.b", "10.0.0.1", "::1", "[::1]", "fe80::1"].filter((host) => !rule.test(host))).toEqual([]);
});
