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
import { DYNAMODB_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { EDITOR_OPERATIONS } from "../../src/operations";
import { refuseWrite } from "../../src/write-policy";
import { KEY_FIELDS } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  const { names, unread } = readFunctionSlots(engine);
  expect(unread).toEqual([]);
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(DYNAMODB_FUNCTIONS.dynamodb).sort());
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
      agentReadings: ["health"],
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
      gate: { module: "src/write-policy.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the confirmation names every write of the table, and PartiQL's writes that change an item", () => {
  const writes = Object.entries(EDITOR_OPERATIONS).flatMap(([name, { writes }]) => (writes ? [name] : []));
  expect(engine.statementLanguageData?.confirmation.operations).toEqual([...writes, "UPDATE", "DELETE"]);
});

describe("the dialog", () => {
  test("offers the keys, the token and the region", () => {
    expect(engine.connection.fields).toEqual([
      "host",
      "port",
      "user",
      "password",
      "sessionToken",
      "region",
      "allowInsecureAuth",
    ]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  test.each([
    ["user", ["r", "AKIA", "a b", "a,b", "a=b", "a/b", "é", "x".repeat(512), "x".repeat(513)]],
    ["sessionToken", ["abc==", "a b", "é", "x".repeat(8_192), "x".repeat(8_193)]],
    ["region", ["us-east-1", "US", "a_b", "x".repeat(64), "x".repeat(65)]],
  ] as const)("takes and refuses the values of %s the source does, in the same words", (field, values) => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === field) as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    for (const value of values) {
      const taken = () => readConnectionOptions({ connection: { host: "localhost", ...KEY_FIELDS, [field]: value } });
      if (pattern.test(value)) expect(taken).not.toThrow();
      else expect(taken).toThrow(rule.format.sentence);
    }
  });
});
