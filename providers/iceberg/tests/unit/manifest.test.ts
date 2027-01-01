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
import { ICEBERG_COMMANDS } from "../../src/command";
import { readConnectionOptions } from "../../src/connection-options";
import { ICEBERG_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { ICEBERG_REQUESTS } from "../../src/requests";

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
  expect([...new Set(names.map(({ name }) => name))].sort()).toEqual(Object.keys(ICEBERG_FUNCTIONS.iceberg).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that nothing is written", () => {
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
    expect(engine.objects?.agentWalkScope).toEqual({ mode: "none" });
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the table that holds no write", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/requests.ts", symbol: "ICEBERG_REQUESTS" },
    });
    expect(new Set(Object.values(ICEBERG_REQUESTS).map(({ method }) => method))).toEqual(new Set(["GET"]));
  });

  test("give each declared field the class its declaration states", () => {
    const declared = engine.connection.declaredFields?.filter(({ name }) => name !== "sessionToken");
    expect(engine.grants?.grants.connectionFieldClasses).toEqual(
      declared?.map(({ name, class: of }) => ({ field: name, class: of })) as never,
    );
    expect(engine.connection.declaredFields?.find(({ name }) => name === "sessionToken")?.class).toBe("secret");
  });
});

describe("the dialog", () => {
  const { dialog, fieldRules = [] } = manifestJson.engines[0]!.connection;
  const patternOf = (field: string) => {
    const format = fieldRules.find((rule) => rule.field === field)?.format;
    if (format === undefined) throw new Error(`no form of ${field}`);
    return { form: new RegExp(format.pattern.source, format.pattern.flags), sentence: format.sentence };
  };
  /** What the package says of a connection, or undefined where it takes it. */
  const refusal = (connection: object): string | undefined => {
    try {
      readConnectionOptions({ connection: { host: "127.0.0.1", ...connection } });
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("offers the sign-ins the package takes, and the fields of each alone", () => {
    const values = dialog.options[0]?.choices.map(({ value }) => value);
    expect(values).toEqual(["none", "token", "oauth", "sigv4"]);
    for (const authMethod of values ?? []) expect(refusal({ authMethod })).not.toStartWith("Sign-in is");
    expect(dialog.shownWhen.map(({ field, when }) => [field, when.equals])).toEqual([
      ["sessionToken", "sigv4"],
      ["region", "sigv4"],
      ["oauthScope", "oauth"],
      ["tokenUrl", "oauth"],
    ]);
  });

  const AWS = { authMethod: "sigv4", user: "ID", password: "secret" };
  const OAUTH = { authMethod: "oauth", user: "id", password: "secret" };
  test.each([
    ["apiPath", {}, ["/", "/api/catalog", "/iceberg/dev%2Fx/"], ["api", "//", "/a/../b", "/a/%2e%2E", "/a?b", "/a b"]],
    ["warehouse", {}, ["lake", "arn:aws:s3tables:x:1:bucket/b", "ö ü"], ["a\u0000", "x".repeat(2_049)]],
    ["password", { authMethod: "token" }, ["a.b-c"], ["a b", "ö", "x".repeat(8_001)]],
    ["sessionToken", AWS, ["abc+/="], ["a b", "x".repeat(8_193)]],
    ["region", AWS, ["eu-west-1"], ["EU", "a.b"]],
    ["oauthScope", OAUTH, ["PRINCIPAL_ROLE:ALL", "a b"], ["a  b", " a", "x".repeat(1_025)]],
    ["tokenUrl", OAUTH, ["https://login.example/t"], ["login.example", "https://a@b/c", "https://a/b?c", "ftp://a/b"]],
  ] as const)("says of %s what the package says", (field, rest, good, bad) => {
    const { form, sentence } = patternOf(field);
    for (const value of good) {
      expect([value, form.test(value), refusal({ allowInsecureAuth: true, ...rest, [field]: value })]).toEqual([
        value,
        true,
        undefined,
      ]);
    }
    for (const value of bad) {
      expect([value, form.test(value), refusal({ allowInsecureAuth: true, ...rest, [field]: value })]).toEqual([
        value,
        false,
        sentence,
      ]);
    }
  });
});

describe("the completion", () => {
  const { wordLists, positions } = manifestJson.engines[0]!.editor.language.completionData;
  const offered = (state: string) =>
    positions
      .filter(({ states }) => states.includes(state))
      .flatMap(({ offers }) =>
        offers.flatMap(({ words }) => wordLists.find(({ name }) => name === words)?.words ?? []),
      );

  test("offers the commands of the table and no other", () => {
    const first = offered("command").filter((word) => word !== "properties");
    const pairs = offered("properties").map((word) => `properties ${word}`);
    expect([...first, ...pairs].sort()).toEqual(Object.keys(ICEBERG_COMMANDS).sort());
  });

  test("offers the option each command takes", () => {
    expect(offered("describe")).toEqual([`--${ICEBERG_COMMANDS.describe.option}`]);
    expect(offered("schema")).toEqual([`--${ICEBERG_COMMANDS.schema.option}`]);
    expect(offered("listRefs")).toEqual([`--${ICEBERG_COMMANDS["list-refs"].option}`]);
  });
});
