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
import { readConnectionOptions } from "../../src/connection-options";
import { COUCHDB_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { OPERATIONS } from "../../src/operations";
import { refuseWrite } from "../../src/write-policy";
import { SIGN_IN } from "../helpers/credentials";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(COUCHDB_FUNCTIONS.couchdb).sort());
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
      gate: { module: "src/write-policy.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the confirmation names every write of the table", () => {
  const writes = Object.entries(OPERATIONS).flatMap(([name, { writes }]) => (writes ? [name] : []));
  expect(engine.statementLanguageData?.confirmation.operations).toEqual(writes);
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
    const taken = ["shop", "a", "a/b+c(d)$-_9", "a_users", "x".repeat(255)];
    const refused = ["_users", "a/_users", "A", "1a", "..", "a%2Fb", "a?b", "a#b", "a b", "x".repeat(256)];
    for (const database of [...taken, ...refused]) {
      const read = () => readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, database } });
      expect([database, pattern.test(database)]).toEqual([database, taken.includes(database)]);
      if (pattern.test(database)) expect(read).not.toThrow();
      else expect(read).toThrow(rule.format.sentence);
    }
  });
});
