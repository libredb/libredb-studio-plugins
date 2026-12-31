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
import { readsOf } from "../../src/functions";
import record from "../../src/index";
import { refuseWrite } from "../../src/read-only";
import { SIGN_IN } from "../helpers/credentials";
import { scripted } from "../helpers/read";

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
      connectionFieldClasses: [{ field: "tlsServerName", class: "identity" }],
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

test("the version it was tested with is the one Test Connection takes as such", async () => {
  const [tested] = manifest.compatibility[0]!.tested;
  expect(tested).toEqual({ version: "2026.2.0" });
  const connection = { options: SIGN_IN, readOnly: false, release: tested!.version };
  expect(await cautionsOf(scripted({}).read, connection)).toEqual([]);
});

test("a function the editor offers is one a read-only connection sends", () => {
  const { functions } = manifestJson.engines[0]!.sqlText.grammar.completionWords;
  expect(functions.length).toBeGreaterThan(5);
  expect(functions.filter((name) => !readsOf("").has(name))).toEqual([]);
});

describe("the dialog", () => {
  test("offers TLS that checks the certificate, and nothing else", () => {
    expect(engine.connection.tls?.modes).toEqual(["verify-system", "verify-ca", "verify-full"]);
    for (const mode of ["disable", "require"] as const) {
      expect(() => readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN }, tls: { mode } })).toThrow();
    }
  });

  test("offers the sign-in, one schema and the certificate's name", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "database", "user", "password", "tlsServerName"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "allowInsecureAuth"]);
  });

  test("takes and refuses the names of a schema the source does, in the same words", () => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === "database") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    const taken = ["SALES", "Größe 1", 'a"b', "x".repeat(128)];
    for (const database of [...taken, "a\nb", "a\u0085b", "x".repeat(129)]) {
      const read = () =>
        readConnectionOptions({
          connection: { host: "localhost", ...SIGN_IN, database },
          tls: { mode: "verify-system" },
        });
      expect([database, pattern.test(database)]).toEqual([database, taken.includes(database)]);
      if (pattern.test(database)) expect(read).not.toThrow();
      else expect(read).toThrow(rule.format.sentence);
    }
  });
});
