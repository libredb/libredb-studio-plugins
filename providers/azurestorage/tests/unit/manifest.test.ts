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
import { API_VERSION } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { AZURE_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { AZURE_REQUESTS } from "../../src/requests";
import { ID, KEY_FIELDS } from "../helpers/credentials";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(AZURE_FUNCTIONS.azurestorage).sort());
});

test("the sign-in says what an account key may do before anything is sent", () => {
  const hints = engine.connection.dialog?.hints ?? [];
  expect(hints.find(({ field }) => field === "authMethod")?.text).toStartWith(
    "Account key reads and changes everything in the account.",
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

  test("name the closed table that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/requests.ts", symbol: "AZURE_REQUESTS" },
    });
    expect(AZURE_REQUESTS).toBeObject();
  });
});

test("the version it names is the one every request asks for, and both products ran in one image", () => {
  const [azure, azurite, ...others] = manifestJson.compatibility;
  expect(others).toEqual([]);
  expect(azure?.versions.list).toEqual([`API-${API_VERSION}`]);
  expect(azurite?.product).toBe("Azurite");
  expect(azurite?.tested[0]?.image).toEqual(azure?.tested[0]?.image as never);
});

describe("the dialog", () => {
  const AZURE = { host: "myaccount.blob.core.windows.net", ...KEY_FIELDS };
  const APPLICATION = { ...AZURE, authMethod: "application", password: "secret", user: ID, tenantId: ID };
  const ruleOf = (field: string) =>
    engine.connection.fieldRules?.find((each) => each.field === field) as {
      required: string;
      format: { pattern: { source: string }; sentence: string };
    };
  const taking = (connection: object) => () => readConnectionOptions({ connection: connection as never });

  test.each([
    ["user", APPLICATION, [ID, ID.toUpperCase().replace("0", "A"), "me", `{${ID}}`, `${ID} `]],
    ["tenantId", APPLICATION, [ID, "contoso.onmicrosoft.com", "common"]],
    ["account", { ...AZURE, host: "localhost" }, ["devstoreaccount1", "ab", "Account", "a-b", "x".repeat(25)]],
    [
      "database",
      AZURE,
      ["containers/reports", "tables/$Metrics1", "queues/a-b", "reports", "containers/a/b", "blobs/a"],
    ],
    ["password", AZURE, ["two words", "ü", "x".repeat(8_193), "line\nbreak"]],
  ] as const)("takes or refuses %s as the source does, in the same words", (field, connection, values) => {
    const { format } = ruleOf(field);
    for (const value of values) {
      const taken = taking({ ...connection, [field]: value });
      if (new RegExp(format.pattern.source).test(value)) expect(taken).not.toThrow(format.sentence);
      else expect(taken).toThrow(format.sentence);
    }
  });

  test.each([
    ["host", { ...AZURE, host: "" }],
    ["password", { ...AZURE, password: "" }],
    ["user", { ...APPLICATION, user: "" }],
    ["tenantId", { ...APPLICATION, tenantId: "" }],
  ])("asks for %s in the source's words", (field, connection) => {
    expect(taking(connection)).toThrow(ruleOf(field).required);
  });
});
