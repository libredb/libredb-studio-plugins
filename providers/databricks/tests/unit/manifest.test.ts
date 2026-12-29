/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source refuses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { readConnectionOptions } from "../../src/connection-options";
import record from "../../src/index";
import { refuseWrite } from "../../src/read-only";
import { READING } from "../../src/reading";
import { PRINCIPAL_FIELDS } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toMatchObject({
    names: [{ name: "pasteReader" }, { name: "databricksLiteral" }],
    unread: [],
  });
});

test("no text that another package's reader takes is claimed for a paste", () => {
  // Studio refuses every package whose claims meet, and https:// is claimed for a Snowflake account's address.
  expect(engine.connection.connectionString?.paste).toMatchObject({
    claims: ["jdbc:databricks://", "databricks://", "jdbc:spark://"],
  });
});

test("a table's column profile is withheld: it scans the whole table on a warehouse that is billed, on one click", () => {
  expect(engine.editor.withholdsColumnProfile).toBe(true);
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that writes are guarded", () => {
    expect(grants).toMatchObject({
      writeReach: "guarded",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the gate that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "gated",
      gate: { module: "src/read-only.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the package reads a statement as Studio does, but for a hint", () => {
  const facts = engine.sqlText?.grammar as unknown as Readonly<Record<string, unknown>>;
  for (const [fact, read] of Object.entries(READING)) {
    // Read as a comment here, whose text the read-only gate then checks for being a hint and nothing else.
    if (fact === "hintsAreCode") continue;
    // A quote without a reading of its own takes the one of both.
    expect({ [fact]: read }).toEqual({ [fact]: (facts[fact] ?? facts.backslashAlwaysEscapes) as never });
  }
});

const FIELDS = ["host", "warehouse", "authMethod", "user", "password", "database", "schema", "workspaceId"];
/** What reading the fields answers: nothing, or the sentence they are refused with. */
function refusalOf(fields: Readonly<Record<string, string>>): string | undefined {
  try {
    readConnectionOptions({ connection: { ...PRINCIPAL_FIELDS, ...fields } });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe("the dialog", () => {
  test("offers the workspace, the warehouse, the sign-in and where names are looked up", () => {
    expect(engine.connection.fields).toEqual(FIELDS);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
    expect(engine.connection.tls.modes).toEqual([]);
    expect(engine.connection.sshTunnel.offered).toBe(false);
  });

  test("says before the first statement what costs", () => {
    const hints = new Map(engine.connection.dialog?.hints?.map(({ field, text }) => [field, text]));
    expect(hints.get("warehouse")).toContain("billed");
    expect(engine.connection.billedCompute).toEqual({ resumedWhen: "always" });
  });

  test("advises no scope that nobody has tried", () => {
    expect(JSON.stringify(manifestJson)).not.toContain("restricted");
  });

  test.each([
    ["user", ["a", "a b", "a:b", "é", "x".repeat(256), "x".repeat(257)]],
    ["password", ["a", "a b", "é", "a\n", "x".repeat(4_096), "x".repeat(4_097)]],
    ["database", ["shop", "my db", "a\u0000", "x".repeat(255), "x".repeat(256)]],
    ["workspaceId", ["1", "x", "1".repeat(20), "1".repeat(21)]],
  ] as const)("takes and refuses the values of %s the source does, in the same words", (field, values) => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === field) as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    for (const value of values) {
      expect({ value, refused: refusalOf({ [field]: value }) }).toEqual({
        value,
        refused: pattern.test(value) ? undefined : rule.format.sentence,
      });
    }
  });

  test("reads a host as the source does", () => {
    const { forms } = engine.connection.hostReading as {
      forms: readonly { pattern: { source: string }; host: string }[];
    };
    const taken = (typed: string): boolean => forms.some(({ pattern }) => new RegExp(pattern.source).test(typed));
    for (const host of [
      "example.cloud.databricks.com",
      "https://example.cloud.databricks.com/",
      "adb-1234567890123456.7.azuredatabricks.net",
      "example.gcp.databricks.com",
      "example.cloud.databricks.us",
      "example.databricks.azure.cn",
      "example.databricks.com?o=1",
      "accounts.cloud.databricks.com",
      "docs.databricks.com",
      "cloud.databricks.com",
      "databricks.com",
      "example.databricksapps.com",
      "example.cloud.databricks.com.example.org",
      "evil-cloud.databricks.com.example.org",
      "a@example.cloud.databricks.com",
      "127.0.0.1",
      "example.cloud.databricks.com.",
      "example.cloud.databricks.com:8443",
      "http://example.cloud.databricks.com",
    ]) {
      const read = refusalOf({ host });
      expect({ host, taken: taken(host) }).toEqual({ host, taken: read === undefined || read.startsWith("All ") });
    }
  });
});
