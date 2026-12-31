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
import { grammarFromFacts, hasConfirmCodeForm } from "@libredb/provider-sdk/sql";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { readConnectionOptions } from "../../src/connection-options";
import record from "../../src/index";
import { kindsOf } from "../../src/objects";
import { ACCESS_TOKEN, serviceAccount } from "../helpers/credentials";
import { IDS } from "../helpers/served";

const manifest = manifestJson as unknown as ProviderManifest;
const engines = manifest.engines.map((engine) => [engine.id, engine] as const);

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(engines.map(([id]) => id)).toEqual(["spanner", "spannerpg"]);
  for (const [, engine] of engines) expect(readFunctionSlots(engine).unread).toEqual([]);
});

test("the tested server is the emulator, by its digest, and the service is stated as not measured", () => {
  // A stand-in is no product Studio lists beside the engine as one a user can connect to.
  for (const { product, tested, versions } of manifest.compatibility) {
    expect(engines.map(([, { displayName }]) => displayName)).toContain(product);
    expect(versions).not.toMatchObject({ kind: "service" });
    for (const { image } of tested ?? [])
      expect(image).toMatchObject({ digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
  }
});

describe("a GoogleSQL statement that takes, replaces or exports rows or calls a procedure asks first, behind a hint too", () => {
  const grammar = grammarFromFacts(manifest.engines[0]!.sqlText!.grammar);
  const asks = (text: string) => hasConfirmCodeForm(text, grammar);

  test.each([
    "@{LOCK_SCANNED_RANGES=exclusive} DELETE FROM t WHERE true",
    "SELECT 1; @{PDML_MAX_PARALLELISM=1} delete t WHERE a = 1",
    "INSERT OR UPDATE INTO t (id, a) VALUES (1, 2)",
    // The server takes it without the OR as well.
    "INSERT UPDATE INTO t (id, a) VALUES (1, 2)",
    // It leaves out a hint that names another engine.
    "@{other.hint=1} EXPORT DATA OPTIONS (uri='gs://b/x', format='csv') AS SELECT 1",
    "@{other.hint=1} CALL cancel_query('1')",
    "@{other.hint=1} CALL compact_all()",
    "@{USE_ADDITIONAL_PARALLELISM=TRUE} insert /* a */ or update t (id) VALUES (1)",
    // It removes nothing yet and asks all the same: the word is looked for anywhere in the code.
    "CREATE TABLE c (id INT64) PRIMARY KEY (id), INTERLEAVE IN PARENT t ON DELETE CASCADE",
  ])("%s", (text) => {
    expect(asks(text)).toBe(true);
  });

  test.each([
    "@{FORCE_INDEX=a} SELECT 1",
    "SELECT `delete`, 'DELETE FROM t', deleted FROM t -- DELETE",
    "INSERT INTO t (id) VALUES (1)",
    "INSERT OR IGNORE INTO t (id) VALUES (1)",
    "GRAPH g MATCH (p) CALL (p) { MATCH (p)-[e]->(a) RETURN a.id AS b } RETURN b",
  ])("and not: %s", (text) => {
    expect(asks(text)).toBe(false);
  });
});

describe.each(engines)("%s", (id, engine) => {
  test("its grants open nothing to a machine, and hold the digests of the manifest's own data", () => {
    const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);
    expect(grants).toMatchObject({
      writeReach: "guarded",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
    });
    expect(grants).toMatchObject(engineDigests(engine));
    expect(engine.agent).toBeUndefined();
  });

  test("the gate it names is there", async () => {
    const { gate } = (engine.safeguards as NonNullable<typeof engine.safeguards>).writePaths.editor as {
      gate: { module: string; symbol: string };
    };
    const module = (await import(`../../${gate.module}`)) as Record<string, unknown>;
    expect(module[gate.symbol]).toBeFunction();
  });

  test("the kinds of its tree are the ones the package reads", () => {
    const kinds = engine.objects?.objectKinds.map(({ id: kind }) => kind) ?? [];
    expect([...kinds].sort()).toEqual([...kindsOf(id === "spanner" ? "g" : "p")].sort());
  });

  test("each field of its own is typed as it is, and the credential is a secret", () => {
    const own = engine.connection.declaredFields ?? [];
    expect(own.map(({ name }) => name)).toEqual(["authMethod", "project", "instance"]);
    for (const { name, dialog } of own.slice(1)) {
      expect({ name, control: dialog?.control }).toEqual({
        name,
        control: { kind: "text", typing: "verbatim", monospace: true },
      });
    }
    expect(engine.connection.fields).toEqual([
      "authMethod",
      "project",
      "instance",
      "database",
      "password",
      "role",
      "host",
      "port",
    ]);
  });

  test.each([
    ["project", ["my-project", "a", "a..b", "A", "a/b", "a%2fb", "..", "test-project", "x".repeat(64), "x".repeat(65)]],
    ["instance", ["my-instance", "a", "a-", "1a", "a/b", "a_b", "x".repeat(64), "x".repeat(65)]],
    ["database", ["my_db", "a", "a-", "Db", "a/b", "x".repeat(30), "x".repeat(31)]],
    ["role", ["reader", "1a", "a-b", "a b", "x".repeat(128), "x".repeat(129)]],
  ] as const)(
    "takes and refuses the values of %s an emulator's connection does, in the same words",
    (field, values) => {
      const rule = engine.connection.fieldRules?.find((each) => each.field === field) as {
        format: { pattern: { source: string }; sentence: string };
      };
      const pattern = new RegExp(rule.format.pattern.source);
      for (const value of values) {
        const taken = () =>
          readConnectionOptions(id, { ...IDS, authMethod: "emulator", host: "localhost", [field]: value } as never);
        if (pattern.test(value)) expect(taken).not.toThrow();
        else expect(taken).toThrow(rule.format.sentence);
      }
    },
  );

  test("what the dialog calls each way to connect is what the source takes", () => {
    const choices = engine.connection.dialog?.options?.find(({ field }) => field === "authMethod")?.choices ?? [];
    expect(choices.map(({ value }) => value)).toEqual(["google", "emulator"]);
    const access = (fields: object) => readConnectionOptions(id, { ...IDS, ...fields } as never).access.kind;
    expect(access({ authMethod: "google", password: serviceAccount() })).toBe("google");
    expect(access({ password: ACCESS_TOKEN })).toBe("google");
    expect(access({ authMethod: "emulator", host: "localhost" })).toBe("emulator");
  });
});

test("the CREATE TABLE of a GoogleSQL result gives a text and bytes a length and leaves NUMERIC as it is", () => {
  const { sqlWriting } = manifest.engines[0] as unknown as {
    readonly sqlWriting: { readonly export: { readonly standsAlone: unknown; readonly bareSpelling: unknown } };
  };
  expect(sqlWriting.export.standsAlone).toEqual(["numeric"]);
  expect(sqlWriting.export.bareSpelling).toEqual([
    { name: "string", spelling: "STRING(MAX)" },
    { name: "bytes", spelling: "BYTES(MAX)" },
  ]);
});
