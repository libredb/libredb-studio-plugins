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
import { KEY_FIELDS } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toMatchObject({ names: [], unread: [] });
});

test("a table's column profile is withheld: it scans the whole table, which AWS bills, on one click", () => {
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

test("the package reads a statement as Studio does, but for what its grammar leaves open", () => {
  const facts = engine.sqlText?.grammar as unknown as Readonly<Record<string, unknown>>;
  for (const [fact, read] of Object.entries(READING)) {
    const stated = facts[fact];
    if (stated === null) expect(read).toBe(false);
    else expect({ [fact]: read }).toEqual({ [fact]: stated as never });
  }
});

describe("the dialog", () => {
  test("takes each field of its own as it is typed: no keyboard corrects it or capitalizes its first letter", () => {
    const fields = engine.connection.declaredFields ?? [];
    expect(fields.map(({ name }) => name)).toEqual(["sessionToken", "region", "workgroup", "outputLocation"]);
    for (const { dialog } of fields)
      expect(dialog?.control).toEqual({ kind: "text", typing: "verbatim", monospace: true });
  });

  test("offers the keys, the token and what a statement is sent with", () => {
    expect(engine.connection.fields).toEqual([
      "host",
      "port",
      "user",
      "password",
      "sessionToken",
      "region",
      "workgroup",
      "outputLocation",
      "database",
      "allowInsecureAuth",
    ]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
  });

  test.each([
    ["user", ["r", "AKIA", "a b", "a,b", "a=b", "a/b", "é", "x".repeat(512), "x".repeat(513)]],
    ["sessionToken", ["abc==", "a b", "é", "x".repeat(8_192), "x".repeat(8_193)]],
    ["region", ["us-east-1", "US", "a_b", "x".repeat(64), "x".repeat(65)]],
    ["workgroup", ["primary", "a b", "é", "x".repeat(128), "x".repeat(129)]],
    ["outputLocation", ["s3://bucket", "s3://bucket/a/", "s3://b", "bucket", "s3://bucket/\u0000"]],
    ["database", ["shop", "my db", "a\u0000", "x".repeat(255), "x".repeat(256)]],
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
