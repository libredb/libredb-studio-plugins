/**
 * The package's manifest, libredb-provider.json, read as the SDK's validator reads it, and the record the entry builds
 * from it, which `defineProvider` holds to the manifest when the entry loads.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compileManifestValidator, refusalSentence } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";

describe("the manifest", () => {
  test("the manifest validates with the SDK's validator for the one engine d1", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict.admitted ? [] : verdict.refusals.map(refusalSentence)).toEqual([]);
    expect(manifestJson.engines.map((engine) => engine.id)).toEqual(["d1"]);
  });

  test("the connection reads the account ID, the database ID and the API token, with no TLS mode and no tunnel", () => {
    const [engine] = manifestJson.engines;
    expect(engine?.connection.fields).toEqual(["accountId", "database", "password"]);
    expect(engine?.connection.tls.modes).toEqual([]);
    expect(engine?.connection.sshTunnel.offered).toBe(false);
  });

  test("the record offers only the four calls every engine answers", () => {
    expect(typeof record).toBe("object");
    expect(manifestJson.calls).toEqual({
      console: { execute: {}, cancel: "not-offered", endScope: "not-offered", transaction: "not-offered" },
      objects: { tree: "not-offered", source: "not-offered" },
      maintenance: { run: "not-offered", preview: "not-offered" },
      monitoring: { panel: "not-offered", poolStats: "not-offered" },
    });
  });
});
