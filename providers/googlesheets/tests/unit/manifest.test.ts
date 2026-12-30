/**
 * The manifest: that the SDK admits it, that its grants say what the package does, and that what it tells a user agrees
 * with what the source takes.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { GOOGLE_SHEETS_FUNCTIONS } from "../../src/functions";
import { requestOf } from "../../src/operations";
import { MAX_REQUEST_LENGTH, SOURCE_KINDS } from "../../src/request";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("it names the functions the package has", () => {
  const { names, unread } = readFunctionSlots(engine);
  expect(unread).toEqual([]);
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(GOOGLE_SHEETS_FUNCTIONS.googlesheets).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that nothing is written", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      decidesAlone: true,
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the table of requests as the proof that nothing writes", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/operations.ts", symbol: "requestOf" },
    });
    expect(requestOf).toBeFunction();
  });
});

describe("what a user is told", () => {
  test("the dialog asks for the spreadsheet and the key, and for nothing else", () => {
    expect(engine.connection.fields).toEqual(["database", "password"]);
    expect(engine.connection.declaredFields).toBeUndefined();
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual([
      "host",
      "port",
      "user",
      "namespaces",
      "tlsServerName",
    ]);
    expect(engine.connection.tls.modes).toEqual([]);
    expect(engine.connection.sshTunnel.offered).toBe(false);
  });

  test("the notes say that nobody has measured it on Google Sheets", () => {
    expect(manifest.compatibility[0]?.notes?.[0]).toStartWith("This package has not been measured on Google Sheets.");
  });

  test("the kinds of the tree are what a request names", () => {
    expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([...SOURCE_KINDS]);
  });

  test("Studio's own reader is handed every request the package takes", () => {
    expect(engine.statementLanguageData?.confirmation).toMatchObject({ maxTextBytes: MAX_REQUEST_LENGTH * 4 });
  });
});
