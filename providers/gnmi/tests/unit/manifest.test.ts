/** The manifest: admitted by the SDK's validator, closed to agents, and in step with what the code reads and refuses. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { GNMI_DEFAULT_PORT } from "../../src/constants";
import { readConnectionOptions } from "../../src/connection-options";
import { GNMI_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { openContext } from "../helpers/served";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

describe("the manifest", () => {
  test("is admitted for the one engine gnmi, and so is the record over it", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
    expect(manifest.engines.map(({ id }) => id)).toEqual(["gnmi"]);
    expect(checkProviderModule(record)).toEqual([]);
  });

  test("closes agent execution and MCP, and grants the health reading alone", () => {
    const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentReadings: ["health"],
      statementLanguage: "gnmiread",
      readsSqlText: false,
      decidesAlone: true,
      ...engineDigests(engine),
    });
    expect(engine.statementLanguageData).toMatchObject({ name: "gnmiread", agent: null });
  });

  test("names the calls and fields the code has", () => {
    expect(engine.connection.defaults?.port).toBe(GNMI_DEFAULT_PORT);
    const { fields } = engine.connection;
    const read = new Set<string>();
    const connection = new Proxy({ host: "127.0.0.1" } as Record<string, unknown>, {
      get: (target, name) => {
        read.add(String(name));
        return target[String(name)];
      },
    });
    readConnectionOptions(openContext(connection));
    expect([...read].sort()).toEqual([...fields].sort());
    const named = Object.values(engine.editor.dialect?.requestFunctions ?? {});
    expect([...new Set<unknown>(named)]).toEqual(Object.keys(GNMI_FUNCTIONS.gnmi));
  });
});
