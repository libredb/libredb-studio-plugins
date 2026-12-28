/**
 * The package's manifest, libredb-provider.json, read as the SDK's validator reads it, and the record the entry builds
 * from it, which `defineProvider` holds to the manifest when the entry loads.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compileManifestValidator, refusalSentence } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";

const [hive, impala] = manifestJson.engines;

describe("the manifest", () => {
  test("the manifest validates with the SDK's validator for the engines hive and impala", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict.admitted ? [] : verdict.refusals.map(refusalSentence)).toEqual([]);
    expect(manifestJson.engines.map((engine) => engine.id)).toEqual(["hive", "impala"]);
    expect(record.manifest).toEqual(manifestJson as unknown as typeof record.manifest);
  });

  test("the two engines differ in the port, the usual login, the block comment, the page clause and the kinds", () => {
    expect([hive?.connection.defaults.port, impala?.connection.defaults.port]).toEqual([10_000, 21_050]);
    const usual = (engine: typeof hive) =>
      engine?.connection.dialog.absentValues.find(({ field }) => field === "thriftAuth")?.value;
    expect([usual(hive), usual(impala)]).toEqual(["password", "none"]);
    expect([hive?.sqlText.grammar.blockComment, impala?.sqlText.grammar.blockComment]).toEqual(["nesting", "flat"]);
    expect([hive?.sqlText.paging.clause, impala?.sqlText.paging.clause]).toEqual(["limit-offset", "limit"]);
    const kinds = (engine: typeof hive) => engine?.objects.objectKinds.map(({ id }) => id);
    expect(kinds(hive)).toEqual(["table", "view", "materialized_view", "function"]);
    expect(kinds(impala)).toEqual(["table", "view", "function"]);
  });

  test("neither engine is exposed to agents or MCP, and the editor alone may write, through the gate", () => {
    for (const engine of manifestJson.engines) {
      expect(engine.mcp).toEqual({ metadataReadChangesState: false, agentCredentialRequired: false });
      expect(engine.safeguards.writePaths).toEqual({
        editor: { reach: "gated", gate: { module: "src/read-only.ts", symbol: "refuseWrite" } },
        objectEdit: { reach: "absent" },
        maintenance: { reach: "absent" },
        transaction: { reach: "absent" },
      });
    }
  });
});
