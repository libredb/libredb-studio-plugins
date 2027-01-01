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
import { TYPESENSE_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { countKinds } from "../../src/objects";
import { TYPESENSE_ROUTES } from "../../src/routes";
import { capturedSend } from "../helpers/captures";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(TYPESENSE_FUNCTIONS.typesense).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that nothing writes", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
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

  test("name the closed table that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/routes.ts", symbol: "TYPESENSE_ROUTES" },
    });
    expect(TYPESENSE_ROUTES).toBeObject();
  });
});

test("the kinds of the tree are those the package counts, in the same order", async () => {
  const kinds = engine.objects?.objectKinds.map(({ id }) => id);
  expect(kinds).toEqual(Object.keys(await countKinds(capturedSend("30.2").send)));
});

describe("the dialog", () => {
  test("offers the address, the key and the collection it is tried on", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "password", "collection", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual([
      "user",
      "database",
      "namespaces",
      "tlsServerName",
    ]);
  });

  test("its port is the one the source dials", () => {
    const { port } = readConnectionOptions({ connection: { host: "localhost" } }).origin;
    expect(engine.connection.defaults?.port).toBe(port);
  });
});
