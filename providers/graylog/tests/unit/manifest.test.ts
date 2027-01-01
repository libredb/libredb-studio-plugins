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
import { GRAYLOG_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { GRAYLOG_ROUTES } from "../../src/routes";
import { USER_FIELDS } from "../helpers/credentials";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(GRAYLOG_FUNCTIONS.graylog).sort());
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
      proof: { module: "src/routes.ts", symbol: "GRAYLOG_ROUTES" },
    });
    expect(GRAYLOG_ROUTES).toBeObject();
  });
});

describe("the dialog", () => {
  test("offers the address, the sign-in and the path", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "apiPath", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  const PREFIXES = ["/logs", "/a/b/", "logs", "/", "/a//b", "/../x", "/a/.", "/a b", "/a?b", "/a#b", "/a%2Fb", "/é"];
  test.each(PREFIXES)("takes or refuses a path prefix as the source does, in the same words: %j", (value) => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === "apiPath") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const taken = () => readConnectionOptions({ connection: { host: "localhost", ...USER_FIELDS, apiPath: value } });
    if (new RegExp(rule.format.pattern.source).test(value)) expect(taken).not.toThrow();
    else expect(taken).toThrow(rule.format.sentence);
  });
});
