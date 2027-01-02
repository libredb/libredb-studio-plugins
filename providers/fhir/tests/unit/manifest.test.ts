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
import { FHIR_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { describeObject, RESOURCE } from "../../src/objects";
import { FHIR_ROUTES } from "../../src/routes";
import { described } from "../helpers/descriptions";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(FHIR_FUNCTIONS.fhir).sort());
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
      proof: { module: "src/routes.ts", symbol: "FHIR_ROUTES" },
    });
    expect(FHIR_ROUTES).toBeObject();
  });
});

test("the editor's own words repeat no filter that every kind has in the tree", () => {
  const filters = describeObject(["Basic"], described()).columns.map(({ name }) => name);
  const words = engine.editor?.language.completionData?.wordLists?.flatMap((list) => list.words) ?? [];
  expect(words).toContain("_has");
  expect(words.filter((word) => filters.includes(word))).toEqual([]);
});

test("the tree has the one kind of object the package lists", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([RESOURCE]);
});

describe("the dialog", () => {
  test("has no credential among its fields, and binds both that decide where the secret is sent", () => {
    const declared = engine.connection.declaredFields?.map(({ name, class: of }) => [name, of]);
    expect(declared).toEqual([
      ["authMethod", "identity"],
      ["tokenUrl", "identity"],
      ["oauthScope", "public"],
    ]);
    const granted = engine.grants?.grants.connectionFieldClasses?.map(({ field, class: of }) => [field, of]);
    expect(granted).toEqual(declared as never);
  });

  test("its port and its sign-ins are those of the source", () => {
    const LOCAL = { host: "localhost", apiPath: "/fhir" };
    const { port } = readConnectionOptions({ connection: LOCAL }).origin;
    expect(engine.connection.defaults?.port).toBe(port);
    const offered = engine.connection.dialog?.options?.find(({ field }) => field === "authMethod")?.choices;
    const signIns: Record<string, object> = {
      none: {},
      basic: { user: "a", password: "b" },
      bearer: { password: "b" },
      oauth: { user: "a", password: "b", tokenUrl: "https://login.test/t" },
    };
    expect(offered?.map(({ value }) => value)).toEqual(Object.keys(signIns));
    for (const [authMethod, fields] of Object.entries(signIns)) {
      expect(() => readConnectionOptions({ connection: { ...LOCAL, authMethod, ...fields } })).not.toThrow();
    }
  });
});
