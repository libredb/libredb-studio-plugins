/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package
 * does, and that what it tells a user agrees with what the source refuses.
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
import { KINDS } from "../../src/object-list";
import { API_VERSION, requestOf } from "../../src/operations";
import { DATE_WORDS, FUNCTIONS, KEYWORDS } from "../../src/soql-words";
import { FIELDS } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toMatchObject({
    names: [{ name: "soqlTable" }, { name: "soqlSelect" }],
    unread: [],
  });
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that no path writes", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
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

  test("name the table that proves it", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/operations.ts", symbol: "requestOf" },
    });
    expect(requestOf).toBeFunction();
  });
});

test("the version it states is the one the package speaks, and none was measured", () => {
  const [row] = manifest.compatibility;
  expect(row).toMatchObject({ product: "Salesforce", versions: { kind: "list", list: [`API-${API_VERSION}`] } });
  expect(row?.notes?.[0]).toStartWith("This package has not been measured on Salesforce.");
});

test("the tree's folders are the ones the source fills", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([...KINDS]);
});

test("the editor's words are the ones the gate knows", () => {
  const text = JSON.stringify([engine.editor, engine.statementLanguageData]);
  for (const word of [...FUNCTIONS, ...KEYWORDS, ...DATE_WORDS]) {
    expect({ word, isOffered: text.toLowerCase().includes(`"${word.toLowerCase()}"`) }).toEqual({
      word,
      isOffered: true,
    });
  }
});

/** What reading the fields answers: nothing, or the sentence they are refused with. */
function refusalOf(fields: Readonly<Record<string, string>>): string | undefined {
  try {
    readConnectionOptions({ ...FIELDS, ...fields });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe("the dialog", () => {
  test("offers the My Domain and the app's key and secret, always over TLS", () => {
    expect(engine.connection.fields).toEqual(["host", "user", "password"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual([
      "port",
      "database",
      "namespaces",
      "tlsServerName",
    ]);
    expect(engine.connection.tls.modes).toEqual([]);
    expect(engine.connection.sshTunnel.offered).toBe(false);
  });

  test("names no old kind of app, which can no longer be made", () => {
    expect(JSON.stringify(manifestJson)).not.toMatch(/connected app/i);
  });

  test.each([
    ["user", ["a", "a b", "a:b", "\u00e9", "x".repeat(512), "x".repeat(513)]],
    ["password", ["a", "a b", "a:b", "\u00e9", "a\n", "x".repeat(512), "x".repeat(513)]],
  ] as const)("takes and refuses the values of %s the source does, in the same words", (field, values) => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === field) as {
      format: { pattern: { source: string }; sentence: string };
    };
    for (const value of values) {
      const isTaken = new RegExp(rule.format.pattern.source).test(value);
      const refused = refusalOf({ [field]: value });
      expect({ value: value.slice(0, 5), isTaken }).toEqual({
        value: value.slice(0, 5),
        isTaken: refused === undefined,
      });
      if (refused !== undefined) expect(refused).toBe(rule.format.sentence);
    }
  });
});
