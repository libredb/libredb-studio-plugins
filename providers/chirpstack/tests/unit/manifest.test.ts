/** The manifest: valid, its grants held to its own digests, and what it closes stated by the package's own table. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { cautionsOf } from "../../src/cautions";
import record from "../../src/index";
import { APPLICATION_KINDS, TENANT_KINDS } from "../../src/paths";
import { ADMIN_KEY, LOGIN_TOKEN } from "../helpers/connection";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as NonNullable<(typeof manifest.engines)[0]>;

describe("the manifest", () => {
  test("is admitted by the SDK's validator for the one engine chirpstack", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
    expect(manifest.engines.map(({ id }) => id)).toEqual(["chirpstack"]);
    expect(checkProviderModule(record)).toEqual([]);
  });

  test("grants a reader and nothing more: no write, no agent and no MCP", () => {
    if (engine.grants === undefined) throw new Error("the engine states no grants");
    const { grants } = composeEngineGrant(engine.grants);
    expect(grants).toMatchObject({
      ...engineDigests(engine),
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      decidesAlone: true,
      readsSqlText: false,
    });
    expect(engine.agent).toBeUndefined();
    expect(engine.mcp).toEqual({ metadataReadChangesState: false, agentCredentialRequired: false });
    expect(engine.statementLanguageData?.agent).toBeNull();
    expect(manifestJson.engines[0]?.safeguards.writePaths).toEqual({
      editor: { reach: "absent", proof: { module: "src/methods.ts", symbol: "CHIRPSTACK_READ_METHODS" } },
      objectEdit: { reach: "absent" },
      maintenance: { reach: "absent" },
      transaction: { reach: "absent" },
    });
  });

  test("names the kinds the tree lists, the cautions an open answers and the functions of the table", () => {
    expect(manifestJson.engines[0]?.objects.objectKinds.map(({ id }) => id)).toEqual([
      ...TENANT_KINDS,
      ...APPLICATION_KINDS,
    ]);
    const cautions = [ADMIN_KEY, LOGIN_TOKEN].flatMap((key) => cautionsOf(key, true).map(({ id }) => id));
    expect(manifestJson.engines[0]?.cautions.map(({ id }) => id)).toEqual(cautions);
    const { names, unread } = readFunctionSlots(engine);
    expect(unread).toEqual([]);
    expect([...new Set(names.map(({ name }) => name))]).toEqual(Object.keys(record.functions?.chirpstack ?? {}));
  });
});
