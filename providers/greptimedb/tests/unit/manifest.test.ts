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
import { EFFECTS } from "../../src/functions";
import record from "../../src/index";
import { KINDS } from "../../src/objects";
import { refuseWrite } from "../../src/read-only";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, and needs no function of its own", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toEqual({ names: [], unread: [] });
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
      readsSqlText: true,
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

test("the dialog offers the sign-in and a database, and refuses name spaces and a TLS name", () => {
  expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "database", "allowInsecureAuth"]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
});

test("the tree's kinds are the ones the source reads", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([...KINDS]);
});

test("the functions that do more than read are confirmed, in quotes too", () => {
  const forms = engine.sqlText?.grammar.confirmCodeForms as readonly unknown[];
  const names = [...EFFECTS].map((name) => name.toUpperCase());
  expect(forms).toEqual([...names.map((name) => [name]), ...names.map((name) => ({ quotedCall: name }))]);
});

test("no cell of a table can be edited, since the server has no UPDATE", () => {
  const refused = new RegExp(engine.safeguards?.inlineEditRefusedColumns?.type as string);
  for (const type of ["String", "TimestampMillisecond", "", "Json"]) expect(refused.test(type)).toBe(true);
});

describe("a page is written behind a statement", () => {
  const endings = engine.sqlText?.paging?.unpagedEndings?.map(({ source, flags }) => new RegExp(source, flags)) ?? [];
  const takesPage = (text: string) => !endings.some((ending) => ending.test(text));

  test.each(["SELECT * FROM t", "SELECT * FROM t LIMIT 10", "SELECT avg(a) RANGE '5m' FROM t ALIGN '1m' FILL PREV"])(
    "that takes one: %s",
    (text) => {
      expect(takesPage(text)).toBe(true);
    },
  );

  test.each(["SELECT * FROM t OFFSET 5", "SELECT * FROM t offset 5 rows\n"])(
    "and not where it has a bound the page would be refused behind: %s",
    (text) => {
      expect(takesPage(text)).toBe(false);
    },
  );
});
