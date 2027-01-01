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
import * as connectionOptions from "../../src/connection-options";
import { SPARQL_FUNCTIONS } from "../../src/functions";
import * as gate from "../../src/gate";
import record from "../../src/index";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(SPARQL_FUNCTIONS.sparql).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state what the gate holds back", () => {
    expect(grants).toMatchObject({
      writeReach: "guarded",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
    });
    expect(engine.policy.writeReach).toBe("guarded");
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the gate that is there", () => {
    expect(engine.safeguards?.writePaths).toEqual({
      editor: { reach: "gated", gate: { module: "src/gate.ts", symbol: "readQuery" } },
      objectEdit: { reach: "absent" },
      maintenance: { reach: "absent" },
      transaction: { reach: "absent" },
    });
    expect(gate.readQuery).toBeFunction();
  });
});

describe("the dialog", () => {
  test("offers the address, the path of the endpoint and the sign-in", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "apiPath", "user", "password", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  test("dials the port the source does where none is given", () => {
    const { origin } = connectionOptions.readConnectionOptions({ connection: { host: "localhost", apiPath: "/" } });
    expect(engine.connection.defaults?.port).toBe(origin.port);
  });
});

test("the actions of a class are those the source writes", () => {
  const path = ["Default graph", "http://example.org/C"];
  for (const { id, kinds } of engine.objects?.rowActions ?? []) {
    expect(kinds).toEqual(["class"]);
    expect(SPARQL_FUNCTIONS.sparql.sparqlRowAction(path, id)).toStartWith("SELECT ");
  }
  expect(engine.objects?.rowActions?.length).toBe(2);
});
