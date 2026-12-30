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
import record from "../../src/index";
import { requireKind } from "../../src/objects";
import { refuseWrite } from "../../src/read-only";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine).unread).toEqual([]);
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
      readsSqlText: true,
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

test("the dialog offers the sign-in, and refuses a database, a name space and a TLS name", () => {
  expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "allowInsecureAuth"]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
});

test("the tree's kind is the one the source reads", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual(["table"]);
  expect(() => requireKind("table")).not.toThrow();
  expect(() => requireKind("view")).toThrow("no kind of the manifest: view");
});

test("one function of the package is named, and the record holds no other", () => {
  expect(readFunctionSlots(engine).names).toEqual([
    { name: "harperBoundEdit", slot: "/sqlWriting/inlineEdit/boundEdit" },
  ]);
  expect(Object.keys(record.functions?.harper ?? {})).toEqual(["harperBoundEdit"]);
});

test("the grid's inline edit is offered", () => {
  expect(engine.sqlWriting).toMatchObject({ forms: { inlineRowEdit: "offered", testData: "not-offered" } });
});

test("each tested version is one the cautions call tested", () => {
  const [compatibility] = manifest.compatibility ?? [];
  expect(compatibility?.tested.map(({ version }) => version)).toEqual(["5.3.7", "5.4.6"]);
});
