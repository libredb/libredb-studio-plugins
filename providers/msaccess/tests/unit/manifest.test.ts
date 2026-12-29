/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with the source.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import * as files from "../../src/files";
import { MSACCESS_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(MSACCESS_FUNCTIONS.msaccess).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that nothing writes and that a file needs an administrator", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
      opensLocalFile: true,
      deniedFileAccessRefusal: "Microsoft Access connections require an administrator",
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("prove the write path by a function that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toMatchObject({
      proof: {
        module: "src/files.ts",
        symbol: "openRegularFileForReading",
      },
    });
    expect(files.openRegularFileForReading).toBeFunction();
  });
});

test("the dialog asks for a file and a password, and for nothing else", () => {
  expect(engine.connection).toMatchObject({
    fields: ["database", "password"],
    opensLocalFile: true,
    tls: { modes: [] },
  });
});
