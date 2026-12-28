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
import * as functions from "../../src/functions";
import record from "../../src/index";
import * as routes from "../../src/routes";
import { API_KEY } from "../helpers/api-key";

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
  expect(names.map(({ name }) => name).sort()).toEqual(
    Object.keys(functions.THETHINGSSTACK_FUNCTIONS.thethingsstack).sort(),
  );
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

  test("prove the write path by a table that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/routes.ts", symbol: "THETHINGSSTACK_ROUTES" },
    });
    expect(routes.THETHINGSSTACK_ROUTES).toBeDefined();
  });
});

describe("the dialog", () => {
  test("offers the key as the one credential, and refuses a user name in words", () => {
    expect(engine.connection.fields).toEqual([
      "host",
      "port",
      "password",
      "identityServerHost",
      "apiPath",
      "allowInsecureAuth",
    ]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual([
      "user",
      "database",
      "namespaces",
      "tlsServerName",
    ]);
  });

  test("takes and refuses the path prefixes the source does", () => {
    const rule = engine.connection.fieldRules?.find(({ field }) => field === "apiPath") as {
      format: { pattern: { source: string } };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    for (const apiPath of [
      "/",
      "/lora",
      "/a/b/",
      "lora",
      "/api",
      "/a/api/v3",
      "/a//b",
      "/a/../b",
      "/a?b",
      "/a%2f",
      "/a b",
    ]) {
      const taken = () =>
        readConnectionOptions({ connection: { host: "localhost", password: API_KEY, apiPath } as never });
      if (pattern.test(apiPath)) expect(taken).not.toThrow();
      else expect(taken).toThrow("Path prefix must");
    }
  });
});
