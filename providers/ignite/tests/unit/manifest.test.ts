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
import { readOperativeKeyword } from "@libredb/provider-sdk/sql";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { cautionsOf } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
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
  const rows = manifest.compatibility.map(({ product, tested }) => [product, tested.map(({ version }) => version)]);
  expect(rows).toEqual([
    ["Apache Ignite", ["2.16.0", "2.18.0"]],
    ["GridGain", ["8.9.41"]],
  ]);
  const facts = { active: true, signInOff: false };
  for (const { tested } of manifest.compatibility) {
    for (const { version } of tested) expect(cautionsOf(SIGN_IN, { ...facts, version })).toEqual([]);
  }
  const { text } = cautionsOf(SIGN_IN, { ...facts, version: "2.19.0" })[0]!;
  for (const { product, tested } of manifest.compatibility) {
    expect(text).toContain(`${product} ${tested.map(({ version }) => version).join(" and ")}`);
  }
});

test("a function the editor offers is one a read-only connection sends", () => {
  const { functions } = manifestJson.engines[0]!.sqlText.grammar.completionWords;
  expect(functions.length).toBeGreaterThan(5);
  const place = (name: string): string =>
    name === "SYSTEM_RANGE" ? "SELECT * FROM SYSTEM_RANGE(1, 2)" : `SELECT ${name}(A)`;
  const refused = functions.filter(
    (name) => refuseWrite(true, place(name), { version: "2.16.0", engine: "calcite" }) !== undefined,
  );
  expect(refused).toEqual([]);
});

test("the grammar leads a reader of the text to the write behind a WITH", () => {
  const { grammar } = engine.sqlText as unknown as { grammar: Parameters<typeof readOperativeKeyword>[1] };
  const lead = (sql: string): string | undefined => readOperativeKeyword(sql, grammar)?.keyword;
  expect(lead("WITH A AS (SELECT 1) DELETE FROM T")).toBe("DELETE");
  expect(lead("WITH A(X) AS (SELECT 1), B AS (SELECT 2) UPDATE T SET X = 1")).toBe("UPDATE");
  expect(lead("WITH A AS (SELECT 1) SELECT * FROM A")).toBe("SELECT");
});

describe("the dialog", () => {
  test("offers the sign-in and one schema", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "database", "user", "password", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
  });

  test("takes and refuses the names of a schema the source does, in the same words", () => {
    const rule = engine.connection.fieldRules?.find((each) => each.field === "database") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    const taken = ["PUBLIC", "odd.Na me", 'a"b', "x".repeat(255)];
    for (const database of [...taken, "a\nb", "a\u0085b", "x".repeat(256)]) {
      const read = () => readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, database } });
      expect([database, pattern.test(database)]).toEqual([database, taken.includes(database)]);
      if (pattern.test(database)) expect(read).not.toThrow();
      else expect(read).toThrow(rule.format.sentence);
    }
  });
});
