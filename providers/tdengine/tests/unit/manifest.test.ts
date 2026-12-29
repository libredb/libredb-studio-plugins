/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source refuses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { cautionsOf } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
import { namesOf } from "../../src/functions";
import record from "../../src/index";
import { refuseWrite } from "../../src/read-only";
import { SIGN_IN } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers", () => {
  expect(checkProviderModule(record)).toEqual([]);
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that writes are guarded", () => {
    expect(grants).toMatchObject({
      writeReach: "guarded",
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

  test("name the gate that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "gated",
      gate: { module: "src/read-only.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the versions it was tested with are the ones Test Connection takes as such", () => {
  const versions = manifest.compatibility[0]!.tested.map(({ version }) => version);
  expect(versions).toEqual(["3.3.8.8", "3.4.4.2"]);
  for (const version of versions) expect(cautionsOf(SIGN_IN, version)).toEqual([]);
  expect(cautionsOf(SIGN_IN, "3.5.0.0")[0]!.text).toContain(versions.join(" and "));
});

test("a function the editor offers is one a read-only connection sends", () => {
  const { functions } = manifestJson.engines[0]!.sqlText.grammar.completionWords;
  expect(functions.length).toBeGreaterThan(5);
  expect(functions.filter((name) => !namesOf("3.3.8.8").reads.has(name.toLowerCase()))).toEqual([]);
});

describe("the dialog", () => {
  test("offers the sign-in and one database", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "database", "user", "password", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
  });

  test("takes and refuses the names of a database the source does, in the same words", () => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === "database") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    const taken = ["power", "Größe 1", "a`b", "x".repeat(64)];
    for (const database of [...taken, "a\nb", "a\u0085b", "x".repeat(65)]) {
      const read = () => readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, database } });
      expect([database, pattern.test(database)]).toEqual([database, taken.includes(database)]);
      if (pattern.test(database)) expect(read).not.toThrow();
      else expect(read).toThrow(rule.format.sentence);
    }
  });
});
