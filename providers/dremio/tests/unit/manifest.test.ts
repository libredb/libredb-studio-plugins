/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user and Studio agrees with what the source does.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";
import { REFUSED_FUNCTIONS } from "../../src/read-functions";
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

test("the dialog offers the sign-in and Context, and refuses what the package does not read", () => {
  expect(engine.connection.fields).toEqual([
    "host",
    "port",
    "authMethod",
    "user",
    "password",
    "allowInsecureAuth",
    "database",
  ]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
  expect(engine.connection.dialog?.options?.[0]?.choices.map(({ value }) => value)).toEqual(["password", "token"]);
});

test("the functions that do more than read are confirmed, in quotes too", () => {
  const forms = engine.sqlText?.grammar.confirmCodeForms as readonly unknown[];
  const names = [...REFUSED_FUNCTIONS.keys()].filter((name) => name !== "LIST_FILES").sort();
  expect(forms.filter(Array.isArray).flat().sort()).toEqual(names);
  expect(
    forms
      .filter((form) => !Array.isArray(form))
      .map((form) => (form as { quotedCall: string }).quotedCall)
      .sort(),
  ).toEqual(names);
});

test("a table is offered with no key and with the types Dremio 26.0.5 took, which are neither JSON nor UUID", () => {
  const { types, ...others } = manifestJson.engines[0]!.sqlWriting.forms.createTable;
  expect(types).not.toContain("JSON");
  expect(types).not.toContain("UUID");
  expect(others).toEqual({ keyType: "INTEGER" });
});

describe("a page is written behind a statement", () => {
  const endings = engine.sqlText?.paging?.unpagedEndings?.map(({ source, flags }) => new RegExp(source, flags)) ?? [];
  const takesPage = (text: string) => !endings.some((ending) => ending.test(text));

  test.each(["SELECT * FROM t", "SELECT * FROM t LIMIT 10", "SELECT fetch FROM t"])("that takes one: %s", (text) => {
    expect(takesPage(text)).toBe(true);
  });

  test.each([
    "SELECT * FROM t OFFSET 5",
    "SELECT * FROM t OFFSET 5 ROWS",
    "SELECT * FROM t FETCH FIRST 5 ROWS ONLY",
    "SELECT * FROM t OFFSET 1 ROWS\nFETCH NEXT ROW ONLY",
  ])("and not where it has a bound the page would be refused behind: %s", (text) => {
    expect(takesPage(text)).toBe(false);
  });
});
