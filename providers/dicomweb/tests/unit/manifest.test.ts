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
import { numberOf } from "../../src/elements";
import { FILTERS } from "../../src/filters";
import { DICOMWEB_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { LEVEL } from "../../src/objects";
import { DICOMWEB_ROUTES, type SearchRoute } from "../../src/routes";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(DICOMWEB_FUNCTIONS.dicomweb).sort());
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
      proof: { module: "src/routes.ts", symbol: "DICOMWEB_ROUTES" },
    });
    expect(DICOMWEB_ROUTES).toBeObject();
  });
});

describe("the editor", () => {
  const { completionData, tokenizerData } = engine.editor?.language ?? {};
  const words = (name: string) => completionData?.wordLists?.find((list) => list.name === name)?.words ?? [];
  /** The words offered where the tokenizer stands in `state`. */
  const offered = (state: string) =>
    (completionData?.positions ?? [])
      .filter(({ states }) => states?.includes(state))
      .flatMap(({ offers }) => offers.flatMap((offer) => ("words" in offer ? words(offer.words as string) : [])));

  test.each(Object.keys(FILTERS) as SearchRoute[])("offers the filters of %s and nothing it would refuse", (route) => {
    const filters = FILTERS[route].map(({ word }) => word);
    expect(offered(route).toSorted()).toEqual(
      [...filters, "limit", "offset", "includefield", "fuzzymatching"].toSorted(),
    );
    expect(tokenizerData?.states.map(({ name }) => name)).toContain(route);
  });

  test("offers no element that the standard has no word for", () => {
    const fields = words("fields");
    expect(fields).toContain("all");
    expect(fields.length).toBeGreaterThan(40);
    expect(fields.filter((word) => word !== "all" && numberOf(word) === undefined)).toEqual([]);
    expect(new Set(fields).size).toBe(fields.length);
  });
});

test("the tree has the one kind of object the package lists", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([LEVEL]);
});

describe("the dialog", () => {
  test("has no credential among its fields, and binds both that decide where the secret is sent", () => {
    const declared = engine.connection.declaredFields?.map(({ name, class: of }) => [name, of]);
    expect(declared).toEqual([
      ["authMethod", "identity"],
      ["tokenUrl", "identity"],
      ["oauthScope", "public"],
    ]);
    const keys = engine.connection.declaredFields?.map((field) => [
      field.cacheKey,
      field.fingerprint,
      field.agentIdentity,
    ]);
    expect(keys).toEqual([
      [true, false, true],
      [false, true, true],
      [true, false, false],
    ]);
    const granted = engine.grants?.grants.connectionFieldClasses?.map(({ field, class: of }) => [field, of]);
    expect(granted).toEqual(declared as never);
  });

  test("its port and its sign-ins are those of the source", () => {
    const LOCAL = { host: "localhost", apiPath: "/dicom-web" };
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
