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

const manifest = manifestJson as unknown as ProviderManifest;
const [tree, table] = manifest.engines as unknown as readonly [Engine, Engine];
type Engine = ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers", () => {
  expect(checkProviderModule(record)).toEqual([]);
});

test("it has one engine for each model, the plain name for the one every version has", () => {
  expect(manifest.engines.map(({ id, displayName }) => [id, displayName])).toEqual([
    ["iotdb", "Apache IoTDB"],
    ["iotdbtable", "Apache IoTDB (table model)"],
  ]);
  expect(manifest.calls.agent).toBeUndefined();
});

describe.each([tree, table])("the grants of $id", (engine) => {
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
  const versions = manifest.compatibility.map(({ engine, tested }) => [engine, tested.map(({ version }) => version)]);
  expect(versions).toEqual([
    ["iotdb", ["1.3.7", "2.0.12"]],
    ["iotdbtable", ["2.0.12"]],
  ]);
  for (const version of ["1.3.7", "2.0.12"]) expect(cautionsOf(SIGN_IN, version)).toEqual([]);
  expect(cautionsOf(SIGN_IN, "2.1.0")[0]!.text).toContain("1.3.7 and 2.0.12");
});

test.each([
  ["tree", 0, "1.3.7"],
  ["table", 1, "2.0.12"],
] as const)(
  "a function the editor offers for the %s model is one a read-only connection sends",
  (dialect, at, version) => {
    const { functions } = manifestJson.engines[at]!.sqlText.grammar.completionWords;
    expect(functions.length).toBeGreaterThan(5);
    const reads = (name: string) =>
      refuseWrite(`select ${name}(a) from ${dialect === "tree" ? "root.x" : "x"}`, dialect, version) === undefined;
    expect(functions.filter((name) => !reads(name))).toEqual([]);
    expect(readsOf(dialect, version).size).toBeGreaterThan(70);
  },
);

test("a statement that acts on the data or the cluster asks first, in both models", () => {
  const forms = (at: number) => manifestJson.engines[at]!.sqlText.grammar.confirmForms.map(([word]) => word);
  const both = "CLEAR DEBUG EXTEND FLUSH KILL LOAD MIGRATE RECONSTRUCT REMOVE REPAIR SET START STOP UNLOAD".split(" ");
  expect(forms(0).toSorted()).toEqual([...both, "CALL", "DEACTIVATE", "SETTLE", "UNSET"].toSorted());
  expect(forms(1).toSorted()).toEqual([...both, "COPY"].toSorted());
});

describe("the dialog", () => {
  test("offers the sign-in, and one branch or one database", () => {
    for (const engine of [tree, table]) {
      expect(engine.connection.fields).toEqual(["host", "port", "database", "user", "password", "allowInsecureAuth"]);
      expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
    }
    const label = (engine: Engine) => engine.connection.dialog?.labels?.find(({ field }) => field === "database")?.text;
    expect([label(tree), label(table)]).toEqual(["Branch", "Database"]);
  });

  test("takes and refuses the names of a database the source does, in the same words", () => {
    const rule = table.connection.fieldRules?.find((each) => each.field === "database") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const pattern = new RegExp(rule.format.pattern.source);
    const taken = ["power", "Größe 1", "a`b", "x".repeat(64)];
    for (const database of [...taken, "a\nb", "a\u0085b", "x".repeat(65)]) {
      const connection = { host: "localhost", ...SIGN_IN, database };
      const read = () => readConnectionOptions({ engine: "iotdbtable", connection });
      expect([database, pattern.test(database)]).toEqual([database, taken.includes(database)]);
      if (pattern.test(database)) expect(read).not.toThrow();
      else expect(read).toThrow(rule.format.sentence);
    }
  });
});
