/**
 * What the manifest declares for Presto: what differs from Trino's engine, and that nothing of it says Trino where a
 * reader would take it for Presto.
 */
import { describe, expect, test } from "bun:test";
import { composeObjectModel, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import { readFunctionSlots } from "@libredb/provider-sdk/calls";
import { engineDigests } from "@libredb/provider-sdk/digests";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";
import { TRINO_FUNCTIONS } from "../../src/overlay";

const manifest = manifestJson as unknown as ProviderManifest;
const trino = manifest.engines.find(({ id }) => id === "trino")!;
const presto = manifest.engines.find(({ id }) => id === "presto")!;

/** The paths of the members that differ, down to the first difference that is no object on both sides. */
function differences(left: unknown, right: unknown, at = ""): string[] {
  if (Bun.deepEquals(left, right)) return [];
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(left) || !isRecord(right)) return [at];
  const names = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return names.flatMap((name) => differences(left[name], right[name], at === "" ? name : `${at}.${name}`));
}

describe("Presto's engine", () => {
  test("is Trino's with its own name, and differs in these members alone", () => {
    const renamed = JSON.parse(JSON.stringify(trino).replaceAll("Trino", "Presto")) as unknown;
    expect(differences(renamed, presto)).toEqual([
      "agent",
      "connection.dialog.hints",
      "editor.explainFormat",
      "editor.schemaRefresh.source",
      "facets.agentReadings",
      "grants.grants.agentCredential",
      "grants.grants.agentExecution",
      "grants.grants.agentReadings",
      "grants.grants.exposable",
      "grants.grants.grammarSha256",
      "grants.grants.statementLanguage",
      "grants.grants.writeReach",
      "grants.reasons.agentExecution",
      "grants.reasons.exposable",
      "grants.reasons.statementRead",
      "grants.reasons.writeReach",
      "id",
      "mcp.exposable",
      "objects.objectKinds",
      "policy.writeReach",
      "presentation.color",
      "presentation.icon.shapes",
      "safeguards.writePaths.editor.gate",
      "safeguards.writePaths.editor.reach",
      "safeguards.writePaths.maintenance.gate",
      "safeguards.writePaths.maintenance.reach",
      "safeguards.writePaths.objectEdit.gate",
      "safeguards.writePaths.objectEdit.reach",
      "safeguards.writePaths.transaction.reach",
      "sqlText.grammar.dollarTags",
      "sqlText.grammar.explainExecutesWithAnalyze",
      "sqlText.grammar.lineCommentEndsAtCarriageReturn",
    ]);
  });

  test("a read-only connection is guarded on every write path, each by the package's own refusal", () => {
    expect(presto.policy.writeReach).toBe("guarded");
    expect(presto.grants?.grants.writeReach).toBe("guarded");
    const gate = (symbol: string) => ({ reach: "gated", gate: { module: "src/read-only.ts", symbol } });
    expect(presto.safeguards.writePaths as unknown).toEqual({
      editor: gate("refuseWrite"),
      objectEdit: gate("refuseAct"),
      maintenance: gate("refuseAct"),
      transaction: { reach: "absent" },
    });
  });

  test("agent mode and MCP are closed, with the reason", () => {
    expect(presto.agent).toBeUndefined();
    expect(presto.facets.agentReadings).toBeUndefined();
    expect(presto.mcp.exposable).toBeUndefined();
    const { exposable, statementRead, agentExecution } = presto.grants!.reasons as Record<string, string>;
    for (const reason of [exposable, statementRead, agentExecution]) expect(reason).toStartWith("Closed: ");
  });

  test("its kinds are the table, whose rows can be written, and the view, whose text can be edited", () => {
    const { objectKinds } = composeObjectModel(presto.objects!);
    expect(
      objectKinds.map(({ id, role, hasSource, acceptsRowWrites, acceptsSourceEdits }) => [
        id,
        role,
        hasSource,
        acceptsRowWrites,
        acceptsSourceEdits,
      ]),
    ).toEqual([
      ["table", "relation", true, true, false],
      ["view", "relation", true, false, true],
    ]);
  });

  test("an EXPLAIN runs what it explains with ANALYZE alone", () => {
    expect(presto.sqlText?.grammar.explainExecutesWithAnalyze).toBe(true);
  });

  test("the grant names the digest of the grammar the manifest states", () => {
    expect(presto.grants?.grants.grammarSha256).toBe(engineDigests(presto).grammarSha256);
  });

  test("the function table serves exactly the names its members state", () => {
    const names = Object.keys(TRINO_FUNCTIONS.presto).sort();
    expect(names).toEqual(["planStatement", "renderPlan", "trinoLiteral"]);
    expect([...new Set(readFunctionSlots(presto).names.map(({ name }) => name))].sort()).toEqual(names);
    expect(Object.keys(record.functions?.presto ?? {}).sort()).toEqual(names);
  });
});
